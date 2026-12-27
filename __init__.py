"""Local-only LoRA browser and a stack delegating to ComfyUI's native loader."""
import asyncio
import hashlib
import io
import json
import math
import logging
import os
import re
import struct
import tempfile
import time
import uuid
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
_presets_lock = asyncio.Lock()
_thumbnail_slots = asyncio.Semaphore(3)
MAX_COVER_BYTES = 256 * 1024 * 1024
MAX_COVER_PIXELS = 180_000_000
MAX_COVER_CACHE_BYTES = 512 * 1024 * 1024
MAX_COVER_CACHE_FILES = 4000
MAX_LOOKUP_CACHE_BYTES = 64 * 1024 * 1024
MAX_LOOKUP_CACHE_FILES = 3000
MAX_PRESETS = 100
MAX_PRESET_COVER_UPLOAD = 32 * 1024 * 1024
_PRESET_ID_RE = re.compile(r"^[a-f0-9]{8,32}$")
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


def _presets_file():
    return PATH_CONFIG.parent / "presets.json"


def _preset_covers_dir():
    return PATH_CONFIG.parent / "preset_covers"


def _validate_preset_id(value):
    if not isinstance(value, str) or not _PRESET_ID_RE.match(value):
        raise ValueError("预设标识无效")
    return value


def validate_preset_items(items):
    if not isinstance(items, list) or not (1 <= len(items) <= 32):
        raise ValueError("预设必须包含 1 到 32 个 LoRA")
    cleaned = []
    seen = set()
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("预设 LoRA 项格式无效")
        name = item.get("name")
        if not isinstance(name, str) or not name.strip() or len(name) > 512:
            raise ValueError("预设中存在无效的 LoRA 名称")
        if name in seen:
            raise ValueError("预设中不能包含重复的 LoRA")
        seen.add(name)
        strengths = {}
        for key in ("strength_model", "strength_clip"):
            strength = item.get(key, 1.0)
            if isinstance(strength, bool) or not isinstance(strength, (int, float)) or not math.isfinite(strength) or not -100 <= strength <= 100:
                raise ValueError("LoRA 强度必须是 -100 到 100 之间的有效数值")
            strengths[key] = float(strength)
        enabled = item.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValueError("LoRA 启用状态必须是布尔值")
        cleaned.append({
            "name": name,
            "strength_model": strengths["strength_model"],
            "strength_clip": strengths["strength_clip"],
            "enabled": enabled,
        })
    return cleaned


def validate_preset_slots(slots, valid_ids):
    if slots is None:
        return None
    if not isinstance(slots, list) or len(slots) > 10:
        raise ValueError("轮盘槽位数据无效")
    cleaned = []
    seen = set()
    for entry in slots:
        if entry is None:
            cleaned.append(None)
        elif isinstance(entry, str) and entry in valid_ids:
            if entry in seen:
                cleaned.append(None)
            else:
                seen.add(entry)
                cleaned.append(entry)
        else:
            raise ValueError("轮盘槽位包含不存在的预设")
    return cleaned


def read_presets_store():
    raw = read_json(_presets_file())
    covers_dir = _preset_covers_dir()
    presets = []
    seen_ids = set()
    for item in raw.get("presets", []) if isinstance(raw.get("presets"), list) else []:
        if not isinstance(item, dict):
            continue
        try:
            pid = _validate_preset_id(item.get("id"))
            if pid in seen_ids:
                continue
            pname = item.get("name")
            if not isinstance(pname, str) or not pname.strip():
                continue
            notes = item.get("notes", "")
            notes = notes.strip()[:1000] if isinstance(notes, str) else ""
            items = validate_preset_items(item.get("items"))
        except ValueError:
            continue
        seen_ids.add(pid)
        has_cover = (covers_dir / f"{pid}.webp").is_file()
        cover_version = item.get("cover_version", 0)
        if not has_cover or not isinstance(cover_version, (int, float)) or isinstance(cover_version, bool):
            cover_version = 0
        created_at = item.get("created_at", 0)
        updated_at = item.get("updated_at", 0)
        presets.append({
            "id": pid,
            "name": pname.strip()[:80],
            "notes": notes,
            "items": items,
            "has_cover": has_cover,
            "cover_version": int(cover_version),
            "created_at": float(created_at) if isinstance(created_at, (int, float)) and not isinstance(created_at, bool) else 0.0,
            "updated_at": float(updated_at) if isinstance(updated_at, (int, float)) and not isinstance(updated_at, bool) else 0.0,
        })
    slots = None
    if isinstance(raw.get("slots"), list):
        slots = []
        seen_slots = set()
        for entry in raw["slots"][:10]:
            if isinstance(entry, str) and entry in seen_ids and entry not in seen_slots:
                seen_slots.add(entry)
                slots.append(entry)
            else:
                slots.append(None)
    return {"schema": 1, "presets": presets, "slots": slots}


def write_presets_store(store):
    target = _presets_file()
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, suffix=".tmp", delete=False) as stream:
            temporary = stream.name
            json.dump(store, stream, ensure_ascii=False, indent=2)
        os.replace(temporary, target)
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)


def save_preset_cover_bytes(preset_id, raw_bytes):
    pid = _validate_preset_id(preset_id)
    if not raw_bytes or len(raw_bytes) > MAX_PRESET_COVER_UPLOAD:
        raise ValueError("封面文件为空或超过 32 MB 上限")
    target = _preset_covers_dir() / f"{pid}.webp"
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw_bytes)) as image:
                if image.width * image.height > MAX_COVER_PIXELS:
                    raise ValueError("封面分辨率过高，无法生成预览（上限 1.8 亿像素）")
                image.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                if image.mode not in ("RGB", "RGBA"):
                    image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
                with tempfile.NamedTemporaryFile(dir=target.parent, suffix=".webp", delete=False) as stream:
                    temporary = Path(stream.name)
                image.save(temporary, "WEBP", quality=85)
        os.replace(temporary, target)
        temporary = None
        return target
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as error:
        raise ValueError("封面图片损坏、格式不支持或分辨率过高") from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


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


@PromptServer.instance.routes.get("/radial-lora/presets")
async def get_presets_route(request):
    store = await asyncio.to_thread(read_presets_store)
    return web.json_response({"presets": store["presets"], "slots": store["slots"]})


@PromptServer.instance.routes.post("/radial-lora/presets/save")
async def save_preset_route(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        if not isinstance(data, dict):
            raise ValueError("请求格式无效")
        raw_id = data.get("id")
        preset_id = _validate_preset_id(raw_id) if raw_id is not None else None
        name = data.get("name")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 80:
            raise ValueError("预设名称不能为空且最多 80 字")
        name = name.strip()
        notes = data.get("notes", "")
        if not isinstance(notes, str) or len(notes.strip()) > 1000:
            raise ValueError("预设备注最多 1000 字")
        notes = notes.strip()
        items = validate_preset_items(data.get("items"))
        now = time.time()
        async with _presets_lock:
            store = await asyncio.to_thread(read_presets_store)
            presets = store["presets"]
            if preset_id is not None:
                target = next((item for item in presets if item["id"] == preset_id), None)
                if target is None:
                    return web.json_response({"error": "未找到要更新的预设"}, status=404)
                target["name"] = name
                target["notes"] = notes
                target["items"] = items
                target["updated_at"] = now
                saved = target
            else:
                if len(presets) >= MAX_PRESETS:
                    raise ValueError(f"最多保存 {MAX_PRESETS} 个预设")
                pid = uuid.uuid4().hex[:16]
                saved = {
                    "id": pid,
                    "name": name,
                    "notes": notes,
                    "items": items,
                    "has_cover": False,
                    "cover_version": 0,
                    "created_at": now,
                    "updated_at": now,
                }
                presets.append(saved)
            await asyncio.to_thread(write_presets_store, store)
            return web.json_response({"preset": saved, "presets": store["presets"], "slots": store["slots"]})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.post("/radial-lora/presets/delete")
async def delete_preset_route(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        preset_id = _validate_preset_id(data.get("id") if isinstance(data, dict) else None)
        async with _presets_lock:
            store = await asyncio.to_thread(read_presets_store)
            before = len(store["presets"])
            store["presets"] = [item for item in store["presets"] if item["id"] != preset_id]
            if len(store["presets"]) == before:
                return web.json_response({"error": "预设不存在"}, status=404)
            if isinstance(store.get("slots"), list):
                store["slots"] = [None if slot == preset_id else slot for slot in store["slots"]]
            await asyncio.to_thread(write_presets_store, store)
            cover_file = _preset_covers_dir() / f"{preset_id}.webp"
            await asyncio.to_thread(cover_file.unlink, missing_ok=True)
            return web.json_response({"deleted": preset_id, "presets": store["presets"], "slots": store["slots"]})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.post("/radial-lora/presets/layout")
async def set_preset_layout_route(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        if not isinstance(data, dict) or "slots" not in data:
            raise ValueError("缺少 slots 参数")
        async with _presets_lock:
            store = await asyncio.to_thread(read_presets_store)
            valid_ids = {item["id"] for item in store["presets"]}
            store["slots"] = validate_preset_slots(data.get("slots"), valid_ids)
            await asyncio.to_thread(write_presets_store, store)
            return web.json_response({"slots": store["slots"]})
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.get("/radial-lora/presets/cover")
async def get_preset_cover_route(request):
    try:
        preset_id = _validate_preset_id(request.query.get("id"))
        target = _preset_covers_dir() / f"{preset_id}.webp"
        if not target.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(target, headers={"X-Content-Type-Options": "nosniff", "Content-Type": "image/webp", "Cache-Control": "no-store"})
    except ValueError:
        raise web.HTTPNotFound()


@PromptServer.instance.routes.post("/radial-lora/presets/cover")
async def set_preset_cover_route(request):
    require_same_origin(request)
    try:
        preset_id = _validate_preset_id(request.query.get("id"))
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=400)
    raw = bytearray()
    try:
        async for chunk in request.content.iter_chunked(65536):
            raw.extend(chunk)
            if len(raw) > MAX_PRESET_COVER_UPLOAD:
                return web.json_response({"error": "封面文件过大，上限 32 MB"}, status=400)
    except Exception:
        return web.json_response({"error": "读取封面数据失败"}, status=400)
    if not raw:
        return web.json_response({"error": "封面文件为空"}, status=400)
    try:
        async with _presets_lock:
            store = await asyncio.to_thread(read_presets_store)
            target = next((item for item in store["presets"] if item["id"] == preset_id), None)
            if target is None:
                return web.json_response({"error": "预设不存在"}, status=404)
            await asyncio.to_thread(save_preset_cover_bytes, preset_id, bytes(raw))
            target["has_cover"] = True
            target["cover_version"] = int(time.time() * 1000)
            target["updated_at"] = time.time()
            await asyncio.to_thread(write_presets_store, store)
            return web.json_response({"preset": target})
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=422)
    except OSError as error:
        return web.json_response({"error": str(error)}, status=400)


@PromptServer.instance.routes.post("/radial-lora/presets/cover/delete")
async def delete_preset_cover_route(request):
    require_same_origin(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    try:
        data = await request.json()
        preset_id = _validate_preset_id(data.get("id") if isinstance(data, dict) else None)
        async with _presets_lock:
            store = await asyncio.to_thread(read_presets_store)
            target = next((item for item in store["presets"] if item["id"] == preset_id), None)
            if target is None:
                return web.json_response({"error": "预设不存在"}, status=404)
            cover_file = _preset_covers_dir() / f"{preset_id}.webp"
            await asyncio.to_thread(cover_file.unlink, missing_ok=True)
            target["has_cover"] = False
            target["cover_version"] = 0
            target["updated_at"] = time.time()
            await asyncio.to_thread(write_presets_store, store)
            return web.json_response({"preset": target})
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


def _is_moss_model(model):
    getter = getattr(model, "get_model_object", None)
    if not callable(getter):
        return False
    try:
        dit = getter("diffusion_model")
    except Exception:
        return False
    return dit is not None and hasattr(dit, "video_head_modulation") and hasattr(dit, "final_norm_video")


def _is_quantized_moss_model(model):
    getter = getattr(model, "get_model_object", None)
    if not callable(getter):
        return False
    try:
        dit = getter("diffusion_model")
    except Exception:
        return False
    if dit is None:
        return False
    layers = getattr(dit, "layers", None)
    scope = dit
    if layers is not None:
        try:
            if len(layers) > 0:
                scope = layers[0]
        except Exception:
            pass
    modules_fn = getattr(scope, "modules", None)
    if not callable(modules_fn):
        return False
    for module in modules_fn():
        weight = getattr(module, "weight", None)
        if weight is None:
            continue
        cls_name = type(weight).__name__
        if "Quantized" in cls_name or "GGML" in cls_name:
            return True
        is_fp = getattr(weight, "is_floating_point", None)
        if callable(is_fp):
            try:
                if not is_fp():
                    return True
            except Exception:
                pass
        dtype_str = str(getattr(weight, "dtype", "")).lower()
        if "float8" in dtype_str or "int8" in dtype_str or "uint8" in dtype_str:
            return True
    return False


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
            },
        }

    RETURN_TYPES = ("MODEL", "CLIP")
    FUNCTION = "apply"
    CATEGORY = "loaders/LoRA"
    DESCRIPTION = "Open the radial wheel to equip LoRAs. Automatically detects native models, full-precision MOSS-Image (fast patch), and quantized MOSS-Image (lossless Bypass via comfyui-moss-toolkit). Empty selection passes through. CLIP is optional for model-only workflows."

    @classmethod
    def VALIDATE_INPUTS(cls, selection):
        try:
            parse_selection(selection)
            return True
        except (ValueError, OSError) as exc:
            return str(exc)

    @classmethod
    def IS_CHANGED(cls, selection, **kwargs):
        return [(item["name"], item["enabled"], lora_path(item["name"]).stat().st_mtime_ns) for item in parse_selection(selection)]

    def apply(self, model, selection, clip=None):
        selected = parse_selection(selection)
        active = [item for item in selected if item.get("enabled", True)]
        if not active:
            return model, clip
        if _is_moss_model(model):
            quantized = _is_quantized_moss_model(model)
            moss_cls = getattr(nodes, "NODE_CLASS_MAPPINGS", {}).get("MOSSLoRA")
            if moss_cls is not None:
                moss_loader = moss_cls()
                for item in active:
                    (model,) = moss_loader.patch(model, item["name"], item["strength_model"], bypass=quantized)
                return model, clip
            if quantized:
                raise ValueError("检测到量化 MOSS-Image 底模，需要安装 comfyui-moss-toolkit（未找到 MOSSLoRA 节点）以启用无损 Bypass 模式。")
            logging.warning("[Radial LoRA] MOSSLoRA not found; falling back to native LoraLoader for full-precision MOSS-Image model.")
        for item in active:
            model, clip = nodes.LoraLoader().load_lora(model, clip, item["name"], item["strength_model"], item["strength_clip"] if clip is not None else 0)
        return model, clip


NODE_CLASS_MAPPINGS = {"RadialLoraStack": RadialLoraStack}
NODE_DISPLAY_NAME_MAPPINGS = {"RadialLoraStack": "LoRA 轮盘 · LoRA Wheel"}
