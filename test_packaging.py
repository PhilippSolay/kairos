"""Packaging guard: the Docker image must ship every module the app imports.

The Dockerfile copies Python modules BY NAME (`COPY kiros.py kiros_web.py … ./`),
so a new module that isn't added to that line passes every other test, builds a
healthy-looking image, and then crash-loops the container on `import` — in prod,
after CI went green. This test walks the app's local imports from its entry
point and fails if the image would be missing one. CI runs it before the build.

Run:  python3 -m unittest -v test_packaging
"""
import ast
import fnmatch
import re
import unittest
from pathlib import Path

HERE = Path(__file__).parent
ENTRY = "kiros_web.py"            # the Dockerfile CMD


def local_imports(source: Path) -> set:
    """File names of the repo-local modules `source` imports (stdlib is ignored)."""
    names = set()
    for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names.add(node.module.split(".")[0])
    return {name + ".py" for name in names if (HERE / (name + ".py")).is_file()}


def modules_the_app_needs() -> set:
    needed, queue = set(), [ENTRY]
    while queue:
        name = queue.pop()
        if name not in needed:
            needed.add(name)
            queue.extend(local_imports(HERE / name))
    return needed


def modules_the_image_copies() -> set:
    dockerfile = (HERE / "Dockerfile").read_text(encoding="utf-8")
    copied = set()
    for line in dockerfile.splitlines():
        if line.strip().upper().startswith("COPY "):
            copied.update(re.findall(r"[\w./-]+\.py", line))
    return copied


class TestDockerImage(unittest.TestCase):
    def test_ships_every_module_the_app_imports(self):
        missing = modules_the_app_needs() - modules_the_image_copies()
        self.assertEqual(missing, set(),
                         "Dockerfile COPY is missing %s — the container would crash on import"
                         % ", ".join(sorted(missing)))

    def test_the_walk_actually_finds_the_apps_modules(self):
        # Guard the guard: if the import walk silently found nothing, the test
        # above would pass vacuously.
        self.assertLessEqual({"kiros_web.py", "kiros.py", "auth.py", "store.py"}, modules_the_app_needs())

    def test_ships_no_test_files_in_the_public_web_folder(self):
        # web/ is copied whole and the server hands out every file in it, to anyone.
        # Test files live there (next to what they test) but are not part of the app.
        ignored = [line.strip() for line in (HERE / ".dockerignore").read_text(encoding="utf-8").splitlines()
                   if line.strip() and not line.startswith("#")]
        tests = sorted(p.relative_to(HERE).as_posix() for p in (HERE / "web").glob("*.test.js"))
        self.assertGreater(len(tests), 0, "the scan found no web tests at all")
        shipped = [t for t in tests if not any(fnmatch.fnmatchcase(t, pattern) for pattern in ignored)]
        self.assertEqual(shipped, [], "add these to .dockerignore — they would be served publicly")


class TestPageMarkup(unittest.TestCase):
    """The app is one page of hand-written markup wired by id. Two elements sharing
    an id don't error — getElementById just returns the first one, and whichever
    script loses writes into the wrong element. (This is how a brain-dump button
    once wiped out the Board's sort dropdown: both were `#bd-sort`.)"""

    def test_every_element_id_is_unique(self):
        html = (HERE / "web" / "index.html").read_text(encoding="utf-8")
        ids = re.findall(r'\sid="([^"]+)"', html)
        self.assertGreater(len(ids), 50, "the id scan found suspiciously little")
        duplicates = sorted({i for i in ids if ids.count(i) > 1})
        self.assertEqual(duplicates, [], "duplicate element ids in web/index.html")


if __name__ == "__main__":
    unittest.main()
