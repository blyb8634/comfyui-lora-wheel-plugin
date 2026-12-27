"""No GPU/server required: python test_backend.py."""
import importlib.util
import asyncio
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, AsyncMock, patch
from PIL import Image

folder = types.ModuleType("folder_paths")
folder.get_system_user_directory = lambda _: str(Path(tempfile.gettempdir()) / 'radial-lora-test-no-config')
native = types.ModuleType("nodes")
native.LoraLoader = Mock()
routes = Mock()
routes.get.side_effect = lambda *_: lambda function: function
routes.post.side_effect = lambda *_: lambda function: function
server = types.ModuleType("server")
server.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(routes=routes))
sys.modules.update(folder_paths=folder, nodes=native, server=server)
spec = importlib.util.spec_from_file_location("radial", Path(__file__).with_name("__init__.py"))
radial = importlib.util.module_from_spec(spec)
sys.modules["radial"] = radial
spec.loader.exec_module(radial)


class BackendTest(unittest.TestCase):
    def test_thumbnail_keeps_source_and_handles_bad_cover(self):
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / 'test.safetensors'
            model.touch()
            source = model.with_suffix('.png')
            Image.new('RGB', (2400, 1200), '#608a72').save(source)
            original = source.read_bytes()
            request = types.SimpleNamespace(query={'name': model.name, 'index': '0'})
            with patch.object(radial, 'lora_path', return_value=model), patch.object(radial, 'PATH_CONFIG', Path(tmp) / 'user' / 'paths.json'):
                response = asyncio.run(radial.get_thumbnail(request))
                self.assertEqual(response.status, 200)
                preview = response._path
                with Image.open(preview) as image:
                    self.assertEqual(image.format, 'WEBP')
                    self.assertLessEqual(max(image.size), 1024)
                self.assertEqual(source.read_bytes(), original)
                cached_at = preview.stat().st_mtime_ns
                self.assertEqual(asyncio.run(radial.get_thumbnail(request))._path.stat().st_mtime_ns, cached_at)
                source.write_bytes(b'broken image')
                bad = asyncio.run(radial.get_thumbnail(request))
                self.assertEqual(bad.status, 422)
                self.assertIn('封面图片损坏', json.loads(bad.text)['error'])

    def test_display_name_preserves_node_type(self):
        self.assertEqual(radial.NODE_DISPLAY_NAME_MAPPINGS['RadialLoraStack'], 'LoRA 轮盘 · LoRA Wheel')

    def test_translation_route(self):
        request = types.SimpleNamespace(headers={'Origin': 'http://localhost:8188'}, host='localhost:8188', content_type='application/json', json=AsyncMock(return_value={'text': 'Hello'}))
        with patch.dict(os.environ, {'RADIAL_LORA_TRANSLATE_URL': ''}):
            self.assertEqual(asyncio.run(radial.translate_description(request)).status, 503)
        request.json = AsyncMock(return_value={'text': ''})
        self.assertEqual(asyncio.run(radial.translate_description(request)).status, 400)
        request.headers['Origin'] = 'http://other.example'
        with self.assertRaises(radial.web.HTTPForbidden): asyncio.run(radial.translate_description(request))
        request.headers['Origin'] = 'http://localhost:8188'
        request.json = AsyncMock(return_value={'text': 'Hello'})

        class Response:
            status = 200
            content = None

            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            async def iter_chunked(self, _): yield b'{"translatedText":"\xe4\xbd\xa0\xe5\xa5\xbd"}'

        response = Response()
        response.content = response

        class Session:
            async def __aenter__(self): return self
            async def __aexit__(self, *args): return False
            def post(self, url, json, allow_redirects):
                self.url, self.payload, self.redirects = url, json, allow_redirects
                return response

        session = Session()
        with patch.dict(os.environ, {'RADIAL_LORA_TRANSLATE_URL': 'https://translate.example', 'RADIAL_LORA_TRANSLATE_KEY': 'secret'}), patch.object(radial.aiohttp, 'ClientSession', return_value=session):
            result = asyncio.run(radial.translate_description(request))
        self.assertEqual(json.loads(result.text), {'text': '你好'})
        self.assertEqual(session.url, 'https://translate.example/translate')
        self.assertEqual(session.payload['api_key'], 'secret')
        self.assertFalse(session.redirects)

    def test_civitai_route(self):
        request = types.SimpleNamespace(headers={'Origin': 'http://localhost:8188'}, host='localhost:8188', content_type='application/json', json=AsyncMock(return_value={'name': 'a.safetensors'}))
        with patch.object(radial, 'lora_path', return_value=Path('a.safetensors')), patch.object(radial.civitai, 'lookup', new=AsyncMock(return_value={'found': False})) as lookup:
            self.assertEqual(asyncio.run(radial.identify_civitai(request)).status, 200)
            lookup.assert_awaited_once()
            request.json = AsyncMock(return_value={'name': 'a', 'refresh': 'yes'})
            self.assertEqual(asyncio.run(radial.identify_civitai(request)).status, 400)
            request.json = AsyncMock(return_value={'name': 'a'})
            lookup.side_effect = radial.civitai.LookupError('limited', 429, 'rate_limited')
            self.assertEqual(asyncio.run(radial.identify_civitai(request)).status, 429)
            request.headers['Origin'] = 'http://untrusted.example'
            with self.assertRaises(radial.web.HTTPForbidden): asyncio.run(radial.identify_civitai(request))

    def test_download_route_removed(self):
        self.assertNotIn('/radial-lora/download', [call.args[0] for call in routes.post.call_args_list])
        self.assertNotIn('/radial-lora/cover', [call.args[0] for call in routes.get.call_args_list])

    def test_mutating_routes_require_origin(self):
        request = types.SimpleNamespace(headers={}, host='localhost:8188')
        for route in (
            radial.set_paths, radial.set_site, radial.identify_civitai, radial.translate_description,
            radial.set_custom_triggers, radial.get_triggers_batch,
            radial.save_preset_route, radial.delete_preset_route, radial.set_preset_layout_route,
            radial.set_preset_cover_route, radial.delete_preset_cover_route,
        ):
            with self.subTest(route=route.__name__), self.assertRaises(radial.web.HTTPForbidden):
                asyncio.run(route(request))

    def test_site_route_roundtrip(self):
        request = types.SimpleNamespace(headers={'Origin': 'http://localhost:8188'}, host='localhost:8188', content_type='application/json', json=AsyncMock(return_value={'site': 'https://civitai.example'}))
        with tempfile.TemporaryDirectory() as tmp, patch.object(radial, 'SITE_CONFIG', Path(tmp) / 'site.json'):
            try:
                self.assertEqual(json.loads(asyncio.run(radial.get_site(types.SimpleNamespace())).text)['site'], radial.civitai.DEFAULT_SITE)
                response = asyncio.run(radial.set_site(request))
                self.assertEqual(response.status, 200)
                self.assertEqual(json.loads(response.text)['site'], 'https://civitai.example')
                self.assertEqual(json.loads(radial.SITE_CONFIG.read_text(encoding='utf-8'))['site'], 'https://civitai.example')
                request.json = AsyncMock(return_value={'site': 'http://not-local.example'})
                self.assertEqual(asyncio.run(radial.set_site(request)).status, 400)
                request.json = AsyncMock(return_value={'site': 'http://127.0.0.1:8000'})
                self.assertEqual(asyncio.run(radial.set_site(request)).status, 200)
                request.json = AsyncMock(return_value={})
                self.assertEqual(asyncio.run(radial.set_site(request)).status, 400)
                request.headers['Origin'] = 'http://untrusted.example'
                with self.assertRaises(radial.web.HTTPForbidden): asyncio.run(radial.set_site(request))
            finally:
                radial.civitai.set_site(radial.civitai.DEFAULT_SITE)

    def test_extra_paths_preserve_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / 'default'; base.mkdir()
            extra = Path(tmp) / 'extra'; extra.mkdir()
            other = Path(tmp) / 'other'; other.mkdir()
            folder.folder_names_and_paths = {'loras': ([str(base), str(other)], {'.safetensors'})}
            folder.filename_list_cache = {'loras': 'stale'}
            folder.add_model_folder_path = lambda _, path: folder.folder_names_and_paths['loras'][0].append(path)
            folder.get_folder_paths = lambda _: folder.folder_names_and_paths['loras'][0][:]
            original_config = radial.PATH_CONFIG
            radial.PATH_CONFIG = Path(tmp) / 'config' / 'paths.json'
            try:
                radial.apply_paths([str(extra), str(extra), str(base)], persist=True)
                self.assertEqual(folder.get_folder_paths('loras'), [str(base), str(other), str(extra)])
                self.assertNotIn('loras', folder.filename_list_cache)
                self.assertEqual(json.loads(radial.PATH_CONFIG.read_text())['extra_paths'], [str(extra), str(base)])
                with self.assertRaises(ValueError): radial.apply_paths([str(Path(tmp) / 'missing')], persist=True)
                self.assertEqual(folder.get_folder_paths('loras')[-1], str(extra))
                radial.apply_paths([], persist=True)
                self.assertEqual(folder.get_folder_paths('loras'), [str(base), str(other)])
                with self.assertRaises(ValueError): radial.validate_paths(['relative/path'])
                server.PromptServer.instance.prompt_queue = Mock()
                server.PromptServer.instance.prompt_queue.get_current_queue.return_value = ([], [])
                request = types.SimpleNamespace(headers={'Origin': 'http://localhost:8188'}, host='localhost:8188', content_type='application/json', json=AsyncMock(return_value={'extra_paths': [str(extra)]}))
                response = asyncio.run(radial.set_paths(request))
                self.assertEqual(response.status, 200)
                self.assertEqual(json.loads(response.text)['effective_paths'], [str(base), str(other), str(extra)])
                server.PromptServer.instance.prompt_queue.get_current_queue.return_value = ([1], [])
                request.json = AsyncMock(return_value={'extra_paths': []})
                self.assertEqual(asyncio.run(radial.set_paths(request)).status, 409)
                self.assertEqual(radial._extra_paths, [str(extra)])
                request.headers['Origin'] = 'http://untrusted.example'
                with self.assertRaises(radial.web.HTTPForbidden): asyncio.run(radial.set_paths(request))
                radial.apply_paths([], persist=True)
            finally:
                radial.PATH_CONFIG = original_config

    def test_cache_trim_keeps_newest(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            for index in range(5):
                item = directory / f"{index}.webp"
                item.write_bytes(b"x" * 10)
                os.utime(item, (index + 1, index + 1))
            radial.trim_cache(directory, 10 ** 9, 2)
            self.assertEqual([item.name for item in sorted(directory.iterdir())], ["3.webp", "4.webp"])

    def test_selection_and_native_chain(self):
        folder.get_filename_list = lambda _: ["a.safetensors", "b.safetensors"]
        folder.get_full_path_or_raise = lambda _, name: name
        native.LoraLoader.reset_mock()
        native.LoraLoader.return_value.load_lora.side_effect = [("m1", "c1"), ("m2", "c2")]
        stack = radial.RadialLoraStack()
        self.assertEqual(stack.apply("m0", "[]", "c0"), ("m0", "c0"))
        selection = json.dumps([{"name": "a.safetensors", "strength_model": .6}, {"name": "b.safetensors", "strength_clip": .2}])
        self.assertEqual(stack.apply("m0", selection, "c0"), ("m2", "c2"))
        self.assertEqual(native.LoraLoader.return_value.load_lora.call_args_list[1].args, ("m1", "c1", "b.safetensors", 1.0, .2))
        native.LoraLoader.return_value.load_lora.side_effect = [("m1", None)]
        stack.apply("m0", '[{"name":"a.safetensors"}]')
        self.assertEqual(native.LoraLoader.return_value.load_lora.call_args.args[-1], 0)
        for invalid in ['{}', '[{"name":"../secret"}]', '[{"name":"a.safetensors","strength_model":NaN}]', '[{"name":"a.safetensors","strength_clip":true}]', '[{"name":"a.safetensors"},{"name":"a.safetensors"}]']:
            with self.assertRaises(ValueError):
                radial.parse_selection(invalid)

    def test_auto_detect_moss_quantized_full_and_native(self):
        class QuantizedTensor:
            dtype = "torch.int8"

        class FakeWeight:
            def __init__(self, dtype, floating=True):
                self.dtype = dtype
                self._floating = floating

            def is_floating_point(self):
                return self._floating

        def make_model(is_moss, weight=None):
            if not is_moss:
                return types.SimpleNamespace(get_model_object=lambda _: object())
            layer = types.SimpleNamespace(modules=lambda: [types.SimpleNamespace(weight=weight)])
            dit = types.SimpleNamespace(video_head_modulation=True, final_norm_video=True, layers=[layer])
            return types.SimpleNamespace(get_model_object=lambda _: dit)

        with tempfile.TemporaryDirectory() as tmp:
            a_path = Path(tmp) / "a.safetensors"; a_path.touch()
            b_path = Path(tmp) / "b.safetensors"; b_path.touch()
            folder.get_filename_list = lambda _: ["a.safetensors", "b.safetensors"]
            folder.get_full_path_or_raise = lambda _, name: str(Path(tmp) / name)
            self.assertNotIn("moss_mode", radial.RadialLoraStack.INPUT_TYPES()["optional"])

            stack = radial.RadialLoraStack()
            selection = json.dumps([{"name": "a.safetensors", "strength_model": 0.75}, {"name": "b.safetensors", "strength_model": 0.35}])
            quant_model = make_model(True, QuantizedTensor())
            int8_model = make_model(True, FakeWeight("torch.int8", floating=False))
            fp8_model = make_model(True, FakeWeight("torch.float8_e4m3fn", floating=True))
            bf16_model = make_model(True, FakeWeight("torch.bfloat16", floating=True))
            native_model = make_model(False)

            self.assertEqual(stack.apply(quant_model, "[]", "c0"), (quant_model, "c0"))

            # Quantized MOSS requires MOSSLoRA
            native.NODE_CLASS_MAPPINGS = {}
            with self.assertRaises(ValueError):
                stack.apply(quant_model, selection, "c0")

            # Full-precision MOSS falls back to native LoraLoader when MOSSLoRA is absent
            native.LoraLoader.reset_mock()
            native.LoraLoader.return_value.load_lora.side_effect = [("fm1", "c1"), ("fm2", "c2")]
            self.assertEqual(stack.apply(bf16_model, selection, "c0"), ("fm2", "c2"))
            self.assertEqual(native.LoraLoader.return_value.load_lora.call_count, 2)

            moss_loader = Mock()
            native.NODE_CLASS_MAPPINGS = {"MOSSLoRA": moss_loader}
            try:
                # Quantized MOSS (QuantizedTensor / int8 / fp8) -> bypass=True
                for q_model in (quant_model, int8_model, fp8_model):
                    moss_loader.reset_mock()
                    moss_loader.return_value.patch.side_effect = [("mm1",), ("mm2",)]
                    self.assertEqual(stack.apply(q_model, selection, "c0"), ("mm2", "c0"))
                    self.assertEqual(moss_loader.return_value.patch.call_args_list[0].args, (q_model, "a.safetensors", 0.75))
                    self.assertEqual(moss_loader.return_value.patch.call_args_list[0].kwargs, {"bypass": True})
                    self.assertEqual(moss_loader.return_value.patch.call_args_list[1].args, ("mm1", "b.safetensors", 0.35))
                    self.assertEqual(moss_loader.return_value.patch.call_args_list[1].kwargs, {"bypass": True})

                # Full-precision MOSS (bf16) -> bypass=False
                moss_loader.reset_mock()
                moss_loader.return_value.patch.side_effect = [("bm1",), ("bm2",)]
                self.assertEqual(stack.apply(bf16_model, selection, "c0"), ("bm2", "c0"))
                self.assertEqual(moss_loader.return_value.patch.call_args_list[0].kwargs, {"bypass": False})
                self.assertEqual(moss_loader.return_value.patch.call_args_list[1].kwargs, {"bypass": False})

                # Non-MOSS model -> native LoraLoader
                moss_loader.reset_mock()
                native.LoraLoader.reset_mock()
                native.LoraLoader.return_value.load_lora.side_effect = [("nm1", "c1"), ("nm2", "c2")]
                self.assertEqual(stack.apply(native_model, selection, "c0"), ("nm2", "c2"))
                moss_loader.return_value.patch.assert_not_called()
                self.assertEqual(native.LoraLoader.return_value.load_lora.call_count, 2)
            finally:
                del native.NODE_CLASS_MAPPINGS

    def test_presets_crud_layout_and_cover(self):
        import io
        with tempfile.TemporaryDirectory() as tmp, patch.object(radial, "PATH_CONFIG", Path(tmp) / "user" / "paths.json"):
            empty_res = asyncio.run(radial.get_presets_route(types.SimpleNamespace()))
            self.assertEqual(empty_res.status, 200)
            self.assertEqual(json.loads(empty_res.text), {"presets": [], "slots": None})

            save_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                content_type="application/json",
                json=AsyncMock(return_value={
                    "name": " 夜景人像组合 ",
                    "notes": " 配合 20 步 ",
                    "items": [
                        {"name": "a.safetensors", "strength_model": 0.85, "enabled": True},
                        {"name": "b.safetensors", "strength_model": 0.4, "enabled": False},
                    ],
                }),
            )
            created = asyncio.run(radial.save_preset_route(save_req))
            self.assertEqual(created.status, 200)
            created_body = json.loads(created.text)
            preset = created_body["preset"]
            pid = preset["id"]
            self.assertEqual(preset["name"], "夜景人像组合")
            self.assertEqual(preset["notes"], "配合 20 步")
            self.assertFalse(preset["has_cover"])
            self.assertEqual(len(preset["items"]), 2)

            save_req.json = AsyncMock(return_value={
                "id": pid,
                "name": "夜景人像v2",
                "notes": "",
                "items": [{"name": "a.safetensors", "strength_model": 1.0}],
            })
            updated = asyncio.run(radial.save_preset_route(save_req))
            self.assertEqual(updated.status, 200)
            self.assertEqual(json.loads(updated.text)["preset"]["name"], "夜景人像v2")

            for bad in (
                {"name": "", "items": [{"name": "a.safetensors"}]},
                {"name": "ok", "items": []},
                {"name": "ok", "items": [{"name": "a.safetensors"}, {"name": "a.safetensors"}]},
                {"name": "ok", "items": [{"name": "a.safetensors", "strength_model": "bad"}]},
            ):
                save_req.json = AsyncMock(return_value=bad)
                self.assertEqual(asyncio.run(radial.save_preset_route(save_req)).status, 400)

            layout_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                content_type="application/json",
                json=AsyncMock(return_value={"slots": [None, pid, pid]}),
            )
            layout_res = asyncio.run(radial.set_preset_layout_route(layout_req))
            self.assertEqual(layout_res.status, 200)
            self.assertEqual(json.loads(layout_res.text)["slots"], [None, pid, None])

            layout_req.json = AsyncMock(return_value={"slots": ["00000000"]})
            self.assertEqual(asyncio.run(radial.set_preset_layout_route(layout_req)).status, 400)

            buf = io.BytesIO()
            Image.new("RGB", (1600, 900), "#4a7a68").save(buf, format="PNG")
            png_bytes = buf.getvalue()

            class BytesContent:
                def __init__(self, payload):
                    self.payload = payload

                async def iter_chunked(self, _):
                    if self.payload:
                        yield self.payload

            cover_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                query={"id": pid},
                content=BytesContent(png_bytes),
            )
            cover_res = asyncio.run(radial.set_preset_cover_route(cover_req))
            self.assertEqual(cover_res.status, 200)
            cover_data = json.loads(cover_res.text)["preset"]
            self.assertTrue(cover_data["has_cover"])
            self.assertGreater(cover_data["cover_version"], 0)

            get_cover_res = asyncio.run(radial.get_preset_cover_route(types.SimpleNamespace(query={"id": pid})))
            self.assertEqual(get_cover_res.status, 200)
            cover_file = get_cover_res._path
            with Image.open(cover_file) as img:
                self.assertEqual(img.format, "WEBP")
                self.assertLessEqual(max(img.size), 1024)

            bad_cover_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                query={"id": pid},
                content=BytesContent(b"not-an-image"),
            )
            self.assertEqual(asyncio.run(radial.set_preset_cover_route(bad_cover_req)).status, 422)

            del_cover_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                content_type="application/json",
                json=AsyncMock(return_value={"id": pid}),
            )
            del_cover_res = asyncio.run(radial.delete_preset_cover_route(del_cover_req))
            self.assertEqual(del_cover_res.status, 200)
            self.assertFalse(json.loads(del_cover_res.text)["preset"]["has_cover"])
            self.assertFalse(cover_file.exists())

            cover_req.content = BytesContent(png_bytes)
            self.assertEqual(asyncio.run(radial.set_preset_cover_route(cover_req)).status, 200)
            self.assertTrue(cover_file.exists())

            del_req = types.SimpleNamespace(
                headers={"Origin": "http://localhost:8188"},
                host="localhost:8188",
                content_type="application/json",
                json=AsyncMock(return_value={"id": pid}),
            )
            del_res = asyncio.run(radial.delete_preset_route(del_req))
            self.assertEqual(del_res.status, 200)
            del_body = json.loads(del_res.text)
            self.assertEqual(del_body["presets"], [])
            self.assertEqual(del_body["slots"], [None, None, None])
            self.assertFalse(cover_file.exists())

    def test_metadata_and_covers(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test.safetensors"
            header = json.dumps({"__metadata__": {"ss_network_dim": "16"}}).encode()
            path.write_bytes(struct.pack("<Q", len(header)) + header)
            path.with_suffix(".json").write_text(json.dumps({"version": {"trainedWords": ["style token"], "baseModel": "Anima"}}))
            for name in ["test.png", "test.2.webp", "test.preview.jpg", "test-other.png"]:
                (Path(tmp) / name).touch()
            self.assertEqual(len(radial.covers(path)), 3)
            data = radial.metadata(path)
            self.assertEqual(data["trigger_words"], ["style token"])
            self.assertEqual(data["base_model"], "Anima")
            self.assertEqual(data["metadata"]["ss_network_dim"], "16")

    def test_custom_triggers_roundtrip_and_info(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model = root / "sub" / "a.safetensors"
            model.parent.mkdir()
            header = json.dumps({"__metadata__": {}}).encode()
            model.write_bytes(struct.pack("<Q", len(header)) + header)
            with patch.object(radial, "PATH_CONFIG", root / "user" / "paths.json"), patch.object(radial, "lora_path", return_value=model):
                post_req = types.SimpleNamespace(
                    headers={"Origin": "http://localhost:8188"},
                    host="localhost:8188",
                    content_type="application/json",
                    json=AsyncMock(return_value={
                        "name": "sub\\a.safetensors",
                        "blocks": [{"label": " 外貌 ", "text": " silver hair, red eyes \n"}, {"label": "", "text": "glow"}],
                    }),
                )
                saved = asyncio.run(radial.set_custom_triggers(post_req))
                self.assertEqual(saved.status, 200)
                self.assertEqual(
                    json.loads(saved.text)["blocks"],
                    [{"label": "外貌", "text": "silver hair, red eyes"}, {"label": "", "text": "glow"}],
                )

                get_req = types.SimpleNamespace(query={"name": "sub/a.safetensors"})
                fetched = asyncio.run(radial.get_custom_triggers_route(get_req))
                self.assertEqual(fetched.status, 200)
                self.assertEqual(len(json.loads(fetched.text)["blocks"]), 2)

                info_res = asyncio.run(radial.get_info(get_req))
                self.assertEqual(info_res.status, 200)
                self.assertEqual(
                    json.loads(info_res.text)["custom_triggers"],
                    [{"label": "外貌", "text": "silver hair, red eyes"}, {"label": "", "text": "glow"}],
                )

                for bad_blocks in (
                    "not-a-list",
                    [{"label": "x", "text": "y"}] * 21,
                    [{"label": "x" * 61, "text": "y"}],
                    [{"label": "x", "text": "y" * 4001}],
                    [{"label": 123, "text": "y"}],
                ):
                    post_req.json = AsyncMock(return_value={"name": "sub/a.safetensors", "blocks": bad_blocks})
                    self.assertEqual(asyncio.run(radial.set_custom_triggers(post_req)).status, 400)

                post_req.json = AsyncMock(return_value={"name": "sub/a.safetensors", "blocks": [{"label": "  ", "text": ""}]})
                cleared = asyncio.run(radial.set_custom_triggers(post_req))
                self.assertEqual(cleared.status, 200)
                self.assertEqual(radial.read_custom_triggers_map(), {})

    def test_triggers_batch_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            names = ["custom.safetensors", "civitai.safetensors", "local.safetensors", "empty.safetensors"]
            paths = {}
            for name in names:
                p = root / name
                header = json.dumps({"__metadata__": {}}).encode()
                p.write_bytes(struct.pack("<Q", len(header)) + header)
                paths[name] = p
            paths["custom.safetensors"].with_suffix(".json").write_text(json.dumps({"trainedWords": ["local-ignored"]}))
            paths["civitai.safetensors"].with_suffix(".json").write_text(json.dumps({"trainedWords": ["local-fallback"]}))
            paths["local.safetensors"].with_suffix(".json").write_text(json.dumps({"trainedWords": ["local-only"]}))

            with patch.object(radial, "PATH_CONFIG", root / "user" / "paths.json"), patch.object(radial, "lora_path", side_effect=lambda name: paths[name] if name in paths else (_ for _ in ()).throw(ValueError("Unknown local LoRA"))):
                radial.save_custom_triggers("custom.safetensors", [{"label": "主", "text": "my custom prompt"}])
                import hashlib
                civitai_cache = radial.PATH_CONFIG.parent / "civitai" / (hashlib.sha256(str(paths["civitai.safetensors"].resolve()).encode()).hexdigest() + ".json")
                civitai_cache.parent.mkdir(parents=True, exist_ok=True)
                civitai_cache.write_text(json.dumps({
                    "schema": 2,
                    "result": {
                        "found": True,
                        "matched_version_id": 2,
                        "versions": [
                            {"id": 1, "trigger_words": ["old"]},
                            {"id": 2, "trigger_words": ["civitai-v2", "style"]},
                        ],
                    },
                }))

                req = types.SimpleNamespace(
                    headers={"Origin": "http://localhost:8188"},
                    host="localhost:8188",
                    content_type="application/json",
                    json=AsyncMock(return_value={"names": names}),
                )
                res = asyncio.run(radial.get_triggers_batch(req))
                self.assertEqual(res.status, 200)
                items = json.loads(res.text)["items"]
                self.assertEqual(items[0], {"name": "custom.safetensors", "source": "custom", "triggers": ["my custom prompt"]})
                self.assertEqual(items[1], {"name": "civitai.safetensors", "source": "civitai", "triggers": ["civitai-v2", "style"]})
                self.assertEqual(items[2], {"name": "local.safetensors", "source": "local", "triggers": ["local-only"]})
                self.assertEqual(items[3], {"name": "empty.safetensors", "source": "none", "triggers": []})

                req.json = AsyncMock(return_value={"names": ["missing.safetensors"]})
                self.assertEqual(asyncio.run(radial.get_triggers_batch(req)).status, 400)

    def test_selection_enabled_mute_toggle(self):
        with tempfile.TemporaryDirectory() as tmp:
            a_path = Path(tmp) / "a.safetensors"; a_path.touch()
            b_path = Path(tmp) / "b.safetensors"; b_path.touch()
            folder.get_filename_list = lambda _: ["a.safetensors", "b.safetensors"]
            folder.get_full_path_or_raise = lambda _, name: str(Path(tmp) / name)

            with self.assertRaises(ValueError):
                radial.parse_selection(json.dumps([{"name": "a.safetensors", "enabled": "yes"}]))

            sel_all = json.dumps([{"name": "a.safetensors", "strength_model": 0.8}, {"name": "b.safetensors", "strength_model": 0.4, "enabled": True}])
            sel_muted = json.dumps([{"name": "a.safetensors", "strength_model": 0.8, "enabled": False}, {"name": "b.safetensors", "strength_model": 0.4, "enabled": True}])
            sel_all_muted = json.dumps([{"name": "a.safetensors", "enabled": False}])

            self.assertNotEqual(
                radial.RadialLoraStack.IS_CHANGED(sel_all),
                radial.RadialLoraStack.IS_CHANGED(sel_muted),
            )

            native.LoraLoader.reset_mock()
            native.LoraLoader.return_value.load_lora.side_effect = [("m1", "c1")]
            stack = radial.RadialLoraStack()
            self.assertEqual(stack.apply("m0", sel_muted, "c0"), ("m1", "c1"))
            self.assertEqual(native.LoraLoader.return_value.load_lora.call_count, 1)
            self.assertEqual(native.LoraLoader.return_value.load_lora.call_args.args, ("m0", "c0", "b.safetensors", 0.4, 1.0))

            class QuantizedTensor:
                dtype = "torch.int8"

            quant_layer = types.SimpleNamespace(modules=lambda: [types.SimpleNamespace(weight=QuantizedTensor())])
            quant_dit = types.SimpleNamespace(video_head_modulation=True, final_norm_video=True, layers=[quant_layer])
            quant_model = types.SimpleNamespace(get_model_object=lambda _: quant_dit)

            moss_loader = Mock()
            moss_loader.return_value.patch.side_effect = [("mm1",)]
            native.NODE_CLASS_MAPPINGS = {"MOSSLoRA": moss_loader}
            try:
                self.assertEqual(stack.apply(quant_model, sel_all_muted, "c0"), (quant_model, "c0"))
                moss_loader.return_value.patch.assert_not_called()
                self.assertEqual(stack.apply(quant_model, sel_muted, "c0"), ("mm1", "c0"))
                moss_loader.return_value.patch.assert_called_once_with(quant_model, "b.safetensors", 0.4, bypass=True)
            finally:
                del native.NODE_CLASS_MAPPINGS


if __name__ == "__main__":
    unittest.main()
