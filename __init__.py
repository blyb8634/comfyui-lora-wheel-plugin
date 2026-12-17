"""Local-only LoRA browser and a stack delegating to ComfyUI's native loader."""
import asyncio
import hashlib
import json
import math
import logging
import os
import struct
import tempfile
import time
import warnings
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
from PIL import Image, UnidentifiedImageError
import folder_paths
import nodes
from server import PromptServer
from . import civitai

WEB_DIRECTORY = "./web"
MAX_JSON = 8 * 1024 * 1024
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".webp"}
PATH_CONFIG = Path(folder_paths.get_system_user_directory("radial_lora")) / "paths.json"
SITE_CONFIG = PATH_CONFIG.parent / "site.json"
_owned_paths = []
_extra_paths = []
_path_lock = asyncio.Lock()
_custom_triggers_lock = asyncio.Lock()
_thumbnail_slots = asyncio.Semaphore(3)
MAX_COVER_BYTES = 256 * 1024 * 1024
MAX_COVER_PIXELS = 180_000_000
MAX_COVER_CACHE_BYTES = 512 * 1024 * 1024
MAX_COVER_CACHE_FILES = 4000
MAX_LOOKUP_CACHE_BYTES = 64 * 1024 * 1024
MAX_LOOKUP_CACHE_FILES = 3000
_last_sweep = 0.0


def validate_paths(paths, require_exists=True):
    if not isinstance(paths, list) or len(paths) > 16:
        raise ValueError("最多添加 16 个目录")
    result = []
    for value in paths:
        if not isinstance(value, str) or not value.strip() or len(value) > 4096:
            raise ValueError("目录必须是非空绝对路径")
        path = Path(value.strip()).expanduser()
        if not path.is_absolute() or (require_exists and not path.is_dir()):
            raise ValueError(f"目录不存在或不是绝对路径：{value}")
        path = path.resolve()
        if path not in [Path(existing) for existing in result]:
            result.append(str(path))
    return result


def apply_paths(paths, persist=False):
    global _owned_paths, _extra_paths
    paths = validate_paths(paths, require_exists=persist)
    if persist:
        PATH_CONFIG.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=PATH_CONFIG.parent, suffix=".tmp", delete=False) as stream:
                temporary = stream.name
                json.dump({"extra_paths": paths}, stream, ensure_ascii=False, indent=2)
            os.replace(temporary, PATH_CONFIG)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)
    registered = folder_paths.folder_names_and_paths["loras"][0]
    # Remove only additions owned by this plugin; preserve all native/other paths.
    registered[:] = [path for path in registered if path not in _owned_paths]
    _owned_paths = []
    for path in paths:
        if Path(path) not in [Path(existing) for existing in registered]:
            folder_paths.add_model_folder_path("loras", path)
            _owned_paths.append(path)
    _extra_paths = paths
    folder_paths.filename_list_cache.pop("loras", None)


def path_state():
    return {"extra_paths": _extra_paths, "effective_paths": folder_paths.get_folder_paths("loras"), "missing_paths": [path for path in _extra_paths if not Path(path).is_dir()]}


if PATH_CONFIG.is_file():
    try:
        apply_paths(json.loads(PATH_CONFIG.read_text(encoding="utf-8"))["extra_paths"])
    except (OSError, ValueError, KeyError) as error:
        logging.warning("[Radial LoRA] Cannot load extra directories: %s", error)

if SITE_CONFIG.is_file():
    try:
        civitai.set_site(json.loads(SITE_CONFIG.read_text(encoding="utf-8"))["site"])
    except (OSError, ValueError, KeyError) as error:
        logging.warning("[Radial LoRA] Cannot load Civitai site: %s", error)


@PromptServer.instance.routes.get("/radial-lora/paths")
async def get_paths(request):
    return web.json_response(path_state())


@PromptServer.instance.routes.get("/radial-lora/site")
async def get_site(request):
    return web.json_response({"site": civitai.site()})


def require_same_origin(request):
    origin = urlsplit(request.headers.get("Origin", ""))
    if origin.scheme not in ("http", "https") or origin.netloc != request.host:
        raise web.HTTPForbidden(text="仅允许同源请求")


@PromptServer.instance.routes.post("/radial-lora/paths")
async def set_paths(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    async with _path_lock:
        try:
            data = await request.json()
            paths = validate_paths(data.get("extra_paths") if isinstance(data, dict) else None)
            if paths != _extra_paths:
                running, pending = PromptServer.instance.prompt_queue.get_current_queue()
                if running or pending:
                    return web.json_response({"error": "请等当前队列完成后再修改模型目录"}, status=409)
                apply_paths(paths, persist=True)
            return web.json_response(path_state())
        except (ValueError, OSError) as error:
            return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.post("/radial-lora/site")
async def set_site(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        civitai.set_site(data.get("site") if isinstance(data, dict) else None)
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=400)
    warning = ""
    try:
        SITE_CONFIG.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=SITE_CONFIG.parent, suffix=".tmp", delete=False) as stream:
                temporary = stream.name
                json.dump({"site": civitai.site()}, stream, ensure_ascii=False, indent=2)
            os.replace(temporary, SITE_CONFIG)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)
    except OSError:
        warning = "已应用于本次运行，但配置写入失败，重启后将恢复默认站点。"
    return web.json_response({"site": civitai.site(), "warning": warning})


def lora_path(name):
    # Only names enumerated by ComfyUI are accepted, never arbitrary client paths.
    if not isinstance(name, str) or name not in folder_paths.get_filename_list("loras"):
        raise ValueError("Unknown local LoRA")
    return Path(folder_paths.get_full_path_or_raise("loras", name))


def read_json(path):
    if path.is_file() and path.stat().st_size <= MAX_JSON:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            return data if isinstance(data, dict) else {}
        except (ValueError, OSError):
            pass
    return {}


def _custom_triggers_file():
    return PATH_CONFIG.parent / "custom_triggers.json"


def _normalize_lora_key(name):
    return str(name).replace("\\", "/")


def validate_custom_triggers(blocks):
    if not isinstance(blocks, list) or len(blocks) > 20:
        raise ValueError("最多添加 20 个自定义触发词区域")
    cleaned = []
    for item in blocks:
        if not isinstance(item, dict):
            raise ValueError("自定义触发词区域格式无效")
        label = item.get("label", "")
        text = item.get("text", "")
        if not isinstance(label, str):
            raise ValueError("区域标签必须是文本")
        if not isinstance(text, str):
            raise ValueError("触发词内容必须是文本")
        label = label.strip()
        text = text.strip()
        if len(label) > 60:
            raise ValueError("区域标签最多 60 字")
        if len(text) > 4000:
            raise ValueError("单个区域触发词最多 4000 字")
        cleaned.append({"label": label, "text": text})
    return cleaned


def read_custom_triggers_map():
    return read_json(_custom_triggers_file())


def get_custom_triggers(name):
    data = read_custom_triggers_map()
    key = _normalize_lora_key(name)
    raw = data.get(key)
    if not isinstance(raw, list):
        raw = data.get(name)
    if not isinstance(raw, list):
        return []
    blocks = []
    for item in raw[:20]:
        if not isinstance(item, dict):
            continue
        label = item.get("label", "")
        text = item.get("text", "")
        blocks.append({
            "label": label.strip()[:60] if isinstance(label, str) else "",
            "text": text.strip()[:4000] if isinstance(text, str) else "",
        })
    return blocks


def save_custom_triggers(name, blocks):
    cleaned = validate_custom_triggers(blocks)
    target = _custom_triggers_file()
    data = read_custom_triggers_map()
    key = _normalize_lora_key(name)
    if key != name:
        data.pop(name, None)
    if any(block["label"] or block["text"] for block in cleaned):
        data[key] = cleaned
    else:
        data.pop(key, None)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, suffix=".tmp", delete=False) as stream:
            temporary = stream.name
            json.dump(data, stream, ensure_ascii=False, indent=2)
        os.replace(temporary, target)
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)
    return cleaned


def resolve_lora_triggers(name, path):
    custom_words = [block["text"].strip() for block in get_custom_triggers(name) if block.get("text", "").strip()]
    if custom_words:
        return {"name": name, "source": "custom", "triggers": custom_words}

    cache_path = PATH_CONFIG.parent / "civitai" / (hashlib.sha256(str(path.resolve()).encode()).hexdigest() + ".json")
    cached = civitai.read_cache(cache_path)
    result = cached.get("result")
    if isinstance(result, dict) and result.get("found"):
        versions = result.get("versions")
        if isinstance(versions, list) and versions:
            matched_id = result.get("matched_version_id")
            version = next((item for item in versions if isinstance(item, dict) and item.get("id") == matched_id), None)
            if version is None:
                version = versions[0] if isinstance(versions[0], dict) else None
            if isinstance(version, dict):
                raw_words = version.get("trigger_words")
                if isinstance(raw_words, list):
                    civitai_words = [word.strip() for word in raw_words if isinstance(word, str) and word.strip()]
                    if civitai_words:
                        return {"name": name, "source": "civitai", "triggers": civitai_words}

    local_words = [word.strip() for word in metadata(path).get("trigger_words", []) if isinstance(word, str) and word.strip()]
    if local_words:
        return {"name": name, "source": "local", "triggers": local_words}

    return {"name": name, "source": "none", "triggers": []}


_cover_listing = {}


def directory_images(directory):
    """List usable local images per directory, cached until the directory changes."""
    root = directory.resolve()
    try:
        stamp = root.stat().st_mtime_ns
    except OSError:
        return []
    cached = _cover_listing.get(root)
    if cached and cached[0] == stamp:
        return cached[1]
    try:
        images = [item for item in root.iterdir() if item.suffix.lower() in IMAGE_TYPES and item.is_file() and item.resolve().parent == root]
    except OSError:
        return []
    _cover_listing[root] = (stamp, images)
    return images


def covers(path):
    # Local adjacent artwork only; no remote fetching or writes to the model library.
    return sorted((item for item in directory_images(path.parent) if item.stem == path.stem or item.name.startswith(path.stem + ".")), key=lambda p: p.name.casefold())


def trim_cache(directory, max_bytes, max_files):
    """Delete the oldest files in a cache directory until it fits its budget."""
    entries = []
    total = 0
    try:
        for item in directory.iterdir():
            if not item.is_file():
                continue
            stat = item.stat()
            entries.append((stat.st_mtime_ns, stat.st_size, item))
            total += stat.st_size
    except OSError:
        return
    if len(entries) <= max_files and total <= max_bytes:
        return
    entries.sort(key=lambda entry: entry[0])
    for index, (_, size, item) in enumerate(entries):
        if len(entries) - index <= max_files and total <= max_bytes:
            break
        try:
            item.unlink()
            total -= size
        except OSError:
            pass


def sweep_caches():
    """Trim thumbnail and lookup caches, at most once every ten minutes."""
    global _last_sweep
    now = time.monotonic()
    if now - _last_sweep < 600:
        return
    _last_sweep = now
    base = PATH_CONFIG.parent
    trim_cache(base / "covers", MAX_COVER_CACHE_BYTES, MAX_COVER_CACHE_FILES)
    trim_cache(base / "civitai", MAX_LOOKUP_CACHE_BYTES, MAX_LOOKUP_CACHE_FILES)


def cover_thumbnail(source):
    """Cache a browser-sized copy outside the model library, leaving the source untouched."""
    stat = source.stat()
    if stat.st_size > MAX_COVER_BYTES:
        raise ValueError("封面文件过大，无法生成预览（上限 256 MB）")
    identity = f"{source.resolve()}:{stat.st_size}:{stat.st_mtime_ns}:{stat.st_ctime_ns}"
    target = PATH_CONFIG.parent / "covers" / (hashlib.sha256(identity.encode()).hexdigest() + ".webp")
    if target.is_file():
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    sweep_caches()
    temporary = None
    try:
        # Pillow warns above its default pixel threshold; our explicit limit handles it.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(source) as image:
                if image.width * image.height > MAX_COVER_PIXELS:
                    raise ValueError("封面分辨率过高，无法生成预览（上限 1.8 亿像素）")
                image.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                if image.mode not in ("RGB", "RGBA"):
                    image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
                with tempfile.NamedTemporaryFile(dir=target.parent, suffix=".webp", delete=False) as stream:
                    temporary = Path(stream.name)
                image.save(temporary, "WEBP", quality=82)
        os.replace(temporary, target)
        temporary = None
        return target
    except (UnidentifiedImageError, Image.DecompressionBombError) as error:
        raise ValueError("封面图片损坏或分辨率过高") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _triggers_from_tag_frequency(raw):
    if not isinstance(raw, str) or not raw.strip():
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(parsed, dict):
        return []
    counts = {}
    for bucket in parsed.values():
        if not isinstance(bucket, dict):
            continue
        for tag, count in bucket.items():
            if not isinstance(tag, str):
                continue
            cleaned = tag.strip()
            if not cleaned:
                continue
            counts[cleaned] = counts.get(cleaned, 0) + (count if isinstance(count, (int, float)) else 1)
    # Only extract clean, concise trigger tags (skip full-sentence caption datasets).
    if not counts or len(counts) > 5 or any(len(tag) > 40 or "\n" in tag for tag in counts):
        return []
    return [tag for tag, _ in sorted(counts.items(), key=lambda item: (-item[1], item[0]))]


def metadata(path):
    meta = {}
    if path.suffix.lower() == ".safetensors":
        try:
            with path.open("rb") as stream:
                length = struct.unpack("<Q", stream.read(8))[0]
                if length <= MAX_JSON:
                    meta = json.loads(stream.read(length)).get("__metadata__", {})
                    if not isinstance(meta, dict):
                        meta = {}
        except (OSError, ValueError, struct.error):
            pass
    sidecar = read_json(path.with_suffix(".json"))
    civitai = read_json(path.with_suffix(".civitai.info"))
    rgthree = read_json(Path(str(path) + ".rgthree-info.json"))
    version = sidecar.get("version", {})
    version = version if isinstance(version, dict) else {}
    model_info = sidecar.get("model", {})
    model_info = model_info if isinstance(model_info, dict) else {}
    words = sidecar.get("trainedWords") or version.get("trainedWords") or civitai.get("trainedWords") or rgthree.get("trainedWords", [])
    if isinstance(words, str):
        words = [words]
    if not isinstance(words, list):
        words = []
    words = [word.get("word", "") if isinstance(word, dict) else word for word in words]
    if not words:
        trigger = meta.get("ss_trigger_words") or meta.get("trigger_words") or meta.get("activation text")
        if trigger:
            words = [str(trigger)]
        else:
            words = _triggers_from_tag_frequency(meta.get("ss_tag_frequency"))
    return {
        "base_model": str(sidecar.get("baseModel") or version.get("baseModel") or model_info.get("baseModel") or civitai.get("baseModel") or rgthree.get("baseModel") or meta.get("ss_base_model_version") or meta.get("modelspec.architecture") or "未知"),
        "trigger_words": [str(word)[:500] for word in words[:32]],
        "metadata": {str(k): str(v)[:2000] for k, v in meta.items() if k in {
            "ss_output_name", "ss_network_module", "ss_network_dim", "ss_network_alpha",
            "ss_base_model_version", "modelspec.title", "modelspec.description", "modelspec.architecture"
        }},
    }


def catalogue():
    result = []
    for name in folder_paths.get_filename_list("loras"):
        try:
            path = Path(folder_paths.get_full_path_or_raise("loras", name))
            result.append({"name": name, "title": path.stem, "cover_count": len(covers(path)), "size_bytes": path.stat().st_size})
        except (OSError, ValueError):
            continue
    return result


@PromptServer.instance.routes.get("/radial-lora/catalog")
async def get_catalog(request):
    return web.json_response(await asyncio.to_thread(catalogue))


@PromptServer.instance.routes.post("/radial-lora/civitai")
async def identify_civitai(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        if not isinstance(data, dict) or type(data.get("refresh", False)) is not bool or type(data.get("details", True)) is not bool:
            raise ValueError("查询参数无效")
        path = lora_path(data.get("name"))
        details = data.get("details", True)
        if details:
            result = await asyncio.wait_for(civitai.lookup(path, PATH_CONFIG.parent / "civitai", data.get("refresh", False)), 90)
        else:
            result = await asyncio.wait_for(civitai.lookup(path, PATH_CONFIG.parent / "civitai", data.get("refresh", False), details=False), 90)
        return web.json_response(result)
    except civitai.LookupError as error:
        return web.json_response({"error": str(error), "code": error.code}, status=error.status)
    except asyncio.TimeoutError:
        return web.json_response({"error": "查询耗时过长，请稍后重试", "code": "timeout"}, status=504)
    except (ValueError, OSError):
        return web.json_response({"error": "本地 LoRA 不存在、不可读或请求参数无效", "code": "invalid_local_file"}, status=400)


@PromptServer.instance.routes.post("/radial-lora/translate")
async def translate_description(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        source = data.get("text") if isinstance(data, dict) else None
        if not isinstance(source, str) or not source.strip() or len(source) > 12000:
            raise ValueError()
    except (ValueError, web.HTTPBadRequest):
        return web.json_response({"error": "介绍文字无效（最多 12000 字）"}, status=400)
    endpoint = os.environ.get("RADIAL_LORA_TRANSLATE_URL", "").strip().rstrip("/")
    if not endpoint:
        return web.json_response({"error": "未配置服务端翻译"}, status=503)
    if not endpoint.endswith("/translate"):
        endpoint += "/translate"
    try:
        parsed = urlsplit(endpoint)
        valid = parsed.hostname and not (parsed.username or parsed.password or parsed.query or parsed.fragment) and (
            parsed.scheme == "https" or (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"})
        )
    except ValueError:
        valid = False
    if not valid:
        return web.json_response({"error": "翻译服务须使用 HTTPS 或本机 HTTP"}, status=503)
    payload = {"q": source, "source": "auto", "target": "zh"}
    key = os.environ.get("RADIAL_LORA_TRANSLATE_KEY")
    if key:
        payload["api_key"] = key
    try:
        timeout = aiohttp.ClientTimeout(total=30, connect=10)
        async with aiohttp.ClientSession(timeout=timeout, trust_env=True) as session:
            async with session.post(endpoint, json=payload, allow_redirects=False) as response:
                if response.status != 200:
                    return web.json_response({"error": f"翻译服务不可用（HTTP {response.status}）"}, status=429 if response.status == 429 else 502)
                raw = bytearray()
                async for chunk in response.content.iter_chunked(8192):
                    raw.extend(chunk)
                    if len(raw) > 65536:
                        raise ValueError("翻译结果过大")
                result = json.loads(raw)
                translated = result.get("translatedText") if isinstance(result, dict) else None
                if not isinstance(translated, str) or not translated:
                    raise ValueError("翻译结果无效")
                return web.json_response({"text": translated[:24000]})
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as error:
        logging.warning("[Radial LoRA] Translation failed: %s", error)
        return web.json_response({"error": "翻译服务暂不可用"}, status=502)


@PromptServer.instance.routes.get("/radial-lora/info")
async def get_info(request):
    try:
        name = request.query.get("name")
        path = lora_path(name)
        info = await asyncio.to_thread(metadata, path)
        custom = await asyncio.to_thread(get_custom_triggers, name)
        return web.json_response({**info, "custom_triggers": custom})
    except (ValueError, OSError):
        raise web.HTTPNotFound()


@PromptServer.instance.routes.get("/radial-lora/custom-triggers")
async def get_custom_triggers_route(request):
    try:
        name = request.query.get("name")
        lora_path(name)
        blocks = await asyncio.to_thread(get_custom_triggers, name)
        return web.json_response({"name": name, "blocks": blocks})
    except (ValueError, OSError):
        raise web.HTTPNotFound()


@PromptServer.instance.routes.post("/radial-lora/custom-triggers")
async def set_custom_triggers(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        if not isinstance(data, dict):
            raise ValueError("请求格式无效")
        name = data.get("name")
        lora_path(name)
        blocks = validate_custom_triggers(data.get("blocks"))
        async with _custom_triggers_lock:
            saved = await asyncio.to_thread(save_custom_triggers, name, blocks)
        return web.json_response({"name": name, "blocks": saved})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.post("/radial-lora/triggers")
async def get_triggers_batch(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        names = data.get("names") if isinstance(data, dict) else None
        if not isinstance(names, list) or len(names) > 32:
            raise ValueError("每次最多查询 32 个 LoRA 触发词")
        targets = [(name, lora_path(name)) for name in names]
        items = await asyncio.to_thread(lambda: [resolve_lora_triggers(name, path) for name, path in targets])
        return web.json_response({"items": items})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.get("/radial-lora/thumbnail")
async def get_thumbnail(request):
    try:
        path = lora_path(request.query.get("name"))
        index = int(request.query.get("index", "0"))
        images = await asyncio.to_thread(covers, path)
        if index < 0 or index >= len(images):
            raise web.HTTPNotFound()
        source = images[index]
    except (ValueError, OSError):
        raise web.HTTPNotFound()
    try:
        async with _thumbnail_slots:
            preview = await asyncio.to_thread(cover_thumbnail, source)
        return web.FileResponse(preview, headers={"X-Content-Type-Options": "nosniff", "Content-Type": "image/webp"})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error) or "封面不可用"}, status=422)


def parse_selection(value):
    if not isinstance(value, str) or len(value) > 65536:
        raise ValueError("LoRA selection must be JSON text (max 64KB)")
    selected = json.loads(value)
    if not isinstance(selected, list) or len(selected) > 32:
        raise ValueError("Select at most 32 LoRAs")
    seen = set()
    for item in selected:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise ValueError("Each selection needs a LoRA name")
        lora_path(item["name"])
        if item["name"] in seen:
            raise ValueError("Duplicate LoRA selection")
        seen.add(item["name"])
        for key in ("strength_model", "strength_clip"):
            strength = item.get(key, 1.0)
            if isinstance(strength, bool) or not isinstance(strength, (int, float)) or not math.isfinite(strength) or not -100 <= strength <= 100:
                raise ValueError("LoRA strengths must be finite numbers between -100 and 100")
            item[key] = float(strength)
        enabled = item.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValueError("LoRA enabled flag must be boolean")
        item["enabled"] = enabled
    return selected


class RadialLoraStack:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "selection": ("RADIAL_LORA_SELECTION", {"default": "[]"}),
            },
            "optional": {
                "clip": ("CLIP",),
                "moss_mode": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "label_on": "MOSS (Bypass)",
                        "label_off": "Anima (原生)",
                        "tooltip": "关闭：Anima / 通用模型（使用 ComfyUI 原生加载器）；开启：MOSS-Image（调用 comfyui-moss-toolkit 的 Bypass 模式，保护 INT8 底模精度）。",
                    },
                ),
            },
        }

    RETURN_TYPES = ("MODEL", "CLIP")
    FUNCTION = "apply"
    CATEGORY = "loaders/LoRA"
    DESCRIPTION = "Open the radial wheel to equip LoRAs. Supports Anima/native loading or MOSS-Image Bypass mode via comfyui-moss-toolkit. Empty selection passes through. CLIP is optional for model-only workflows."

    @classmethod
    def VALIDATE_INPUTS(cls, selection):
        try:
            parse_selection(selection)
            return True
        except (ValueError, OSError) as exc:
            return str(exc)

    @classmethod
    def IS_CHANGED(cls, selection, **kwargs):
        return (
            bool(kwargs.get("moss_mode", False)),
            [(item["name"], item["enabled"], lora_path(item["name"]).stat().st_mtime_ns) for item in parse_selection(selection)],
        )

    def apply(self, model, selection, clip=None, moss_mode=False):
        selected = parse_selection(selection)
        active = [item for item in selected if item.get("enabled", True)]
        if not active:
            return model, clip
        if moss_mode:
            moss_cls = getattr(nodes, "NODE_CLASS_MAPPINGS", {}).get("MOSSLoRA")
            if moss_cls is None:
                raise ValueError("MOSS (Bypass) 模式需要安装 comfyui-moss-toolkit（未找到 MOSSLoRA 节点）。若使用 BF16 底模，请切回 Anima (原生) 模式。")
            moss_loader = moss_cls()
            for item in active:
                (model,) = moss_loader.patch(model, item["name"], item["strength_model"], bypass=True)
            return model, clip
        for item in active:
            model, clip = nodes.LoraLoader().load_lora(model, clip, item["name"], item["strength_model"], item["strength_clip"] if clip is not None else 0)
        return model, clip


NODE_CLASS_MAPPINGS = {"RadialLoraStack": RadialLoraStack}
NODE_DISPLAY_NAME_MAPPINGS = {"RadialLoraStack": "LoRA 轮盘 · LoRA Wheel"}
