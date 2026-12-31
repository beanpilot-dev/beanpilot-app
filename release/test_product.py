from hashlib import sha256
import unittest

import product


class ProductTest(unittest.TestCase):
    def setUp(self):
        self.args = [
            "v0.1.0",
            "a" * 40,
            "123",
            ["sha256:" + digit * 64 for digit in "123"],
        ]

    def test_release_and_manifest_identify_one_pair(self):
        data, info = product.metadata(*self.args)
        self.assertEqual(info["schema"], 1)
        self.assertEqual(info["app_sha"], "a" * 40)
        self.assertEqual(info["core_sha"], product.core_pin())
        self.assertEqual(info["run_id"], 123)
        self.assertEqual(info["compose_sha256"], sha256(data).hexdigest())
        self.assertEqual(list(info["images"]), ["ui", "srv", "core"])
        for name, image in info["images"].items():
            self.assertIn(f'x-{name}: &{name} "{image}"'.encode(), data)
        self.assertNotIn(b"_IMAGE__", data)
        self.assertNotIn(b"build:", data)
        self.assertEqual(data.count(b"ghcr.io/beanpilot-dev/beanpilot@sha256:"), 3)
        self.assertIn(b"127.0.0.1:${PORT:-5298}:80", data)

    def test_input_rejection(self):
        for index, value in (
            (0, "v1.0"),
            (0, "v01.0.0"),
            (0, "latest"),
            (0, "v1.0.0\n"),
            (1, "main"),
            (2, "0"),
            (2, "12x"),
            (3, []),
            (3, [*self.args[3][:2], "external:latest"]),
            (3, [self.args[3][0]] * 3),
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                args = self.args.copy()
                args[index] = value
                product.metadata(*args)

    def test_local_checks_use_the_release_template(self):
        images = {key: f"beanpilot-test:{key}" for key in product.COMPONENTS}
        data = product.compose("v0.1.0", images)
        for key in product.COMPONENTS:
            self.assertEqual(data.count(images[key].encode()), 1)
        self.assertNotIn(b"__VERSION__", data)
