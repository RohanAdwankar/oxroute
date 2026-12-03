import copy
import json
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = runpy.run_path(str(ROOT / "scripts/project-rich-content.py"))["project_rich_content"]


class RichContentChecks(unittest.TestCase):
    def test_prose_and_formatted_values(self):
        text = "1 < 2 > 0; <field>; -2.5e-6; AAABBB=="
        self.assertEqual(PROJECT({"format": "text", "content": text})["text"], text)
        projected = PROJECT({"format": "html", "content": "<p>Cost <strong>$1,234.50</strong>, <em>-2.5e-6</em></p><p><code>&lt;field&gt;</code> &amp; 1 &lt; 2</p><pre>  a  b\n c</pre>"})["text"]
        for value in ("$1,234.50", "-2.5e-6", "<field>", "& 1 < 2", "  a  b\n c"):
            self.assertIn(value, projected)

    def test_embedded_media_is_structural(self):
        for tag, attribute in (("img", "src"), ("video", "src"), ("audio", "src"), ("object", "data"), ("embed", "src"), ("iframe", "src")):
            for url in ("data:image/png;base64,ABCD" * 50, "DaTa:application/octet-stream,encoded%20content"):
                with self.subTest(tag=tag, url=url[:20]):
                    record = {"format": "html", "content": f'<p>Before <{tag} {attribute}="{url}" alt="Caption"></{tag}> after AAABBB==</p>', "source": {"id": "record", "url": "https://example.test/source"}}
                    original = copy.deepcopy(record)
                    result = PROJECT(record)
                    self.assertNotIn(url, json.dumps(result))
                    self.assertTrue(result["media"][0]["embedded"])
                    self.assertIn("Before", result["text"])
                    self.assertIn("after AAABBB==", result["text"])
                    self.assertEqual(result["source"], record["source"])
                    self.assertEqual(record, original)

    def test_links_and_nonprose_markup(self):
        result = PROJECT({"format": "html", "content": '<a href="https://example.test/a?x=1&amp;y=2">Source</a><a href="data:text/plain,embedded">Label</a><img src="https://example.test/image" alt="Visible caption"><!-- encoded-comment --><script>encoded-script</script><style>encoded-style</style><svg><image href="data:image/png;base64,hidden"></image></svg>'})
        self.assertEqual(result["links"], [{"url": "https://example.test/a?x=1&y=2"}, {"embedded": True}])
        self.assertIn("Source", result["text"])
        self.assertIn("Label", result["text"])
        self.assertIn("Visible caption", result["text"])
        self.assertEqual(result["media"][0]["url"], "https://example.test/image")
        for excluded in ("encoded-comment", "encoded-script", "encoded-style", "base64,hidden"):
            self.assertNotIn(excluded, json.dumps(result))

    def test_explicit_format_and_shapes(self):
        for invalid in (None, [], {"content": 7, "format": "html"}, {"content": "<p>x</p>"}, {"content": "x", "format": "other"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                PROJECT(invalid)

    def test_private_file_workflow_and_bounded_emission(self):
        script = ROOT / "scripts/project-rich-content.py"
        compile(script.read_text(), str(script), "exec")
        with tempfile.TemporaryDirectory(prefix="rich-projection-") as directory:
            source, output = (Path(directory) / name for name in ("source.json", "projected.json"))
            original = json.dumps({"format": "html", "content": '<p>Result <b>42.5%</b><img src="data:image/png;base64,private-media" alt="Chart"></p>', "source": {"id": "reference"}})
            source.write_text(original)
            result = subprocess.run([sys.executable, str(script), str(source), str(output)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("private-media", result.stdout + result.stderr)
            projected = subprocess.run(["node", "scripts/project-diagnostic.mjs", str(output), "{text,source,media}", "1000", "10"], cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(projected.returncode, 0, projected.stderr)
            self.assertIn("42.5%", json.loads(projected.stdout)["text"])
            self.assertNotIn("private-media", projected.stdout)
            withheld = subprocess.run(["node", "scripts/project-diagnostic.mjs", str(output), ".", "10", "10"], cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(withheld.returncode, 0)
            self.assertEqual(withheld.stdout, "")
            retry = subprocess.run([sys.executable, str(script), str(source), str(output)], capture_output=True, text=True)
            self.assertNotEqual(retry.returncode, 0)
            self.assertEqual(source.read_text(), original)
            self.assertIn("42.5%", json.loads(output.read_text())["text"])
            invalid, withheld_output = Path(directory) / "invalid.json", Path(directory) / "withheld.json"
            invalid.write_text('{"format":"html","content":private-content}')
            rejected = subprocess.run([sys.executable, str(script), str(invalid), str(withheld_output)], capture_output=True, text=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertNotIn("private-content", rejected.stdout + rejected.stderr)
            self.assertFalse(withheld_output.exists())

if __name__ == "__main__":
    unittest.main()
