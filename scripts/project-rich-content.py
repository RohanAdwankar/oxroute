"""Private rich-content projection; final emission uses project-diagnostic.mjs."""
import json
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

BLOCKS = frozenset("address article aside blockquote br dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tr ul".split())
MEDIA = frozenset(("img", "audio", "video", "source", "object", "embed", "iframe", "svg"))
HIDDEN = frozenset(("script", "style", "svg"))


class RichText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.links, self.media, self.hidden = [], [], [], []

    @staticmethod
    def reference(value):
        if value is None:
            return {}
        return {"embedded": True} if urlsplit(value).scheme.lower() == "data" else {"url": value}

    def handle_starttag(self, tag, attrs):
        if self.hidden:
            if tag in HIDDEN:
                self.hidden.append(tag)
            return
        attrs = dict(attrs)
        if tag in MEDIA:
            self.media.append({"kind": tag, **self.reference(attrs.get("data") if tag == "object" else attrs.get("src"))})
            if tag == "img" and attrs.get("alt"):
                self.parts.append(attrs["alt"])
        if tag in HIDDEN:
            self.hidden.append(tag)
            return
        if tag == "a" and attrs.get("href"):
            self.links.append(self.reference(attrs["href"]))
        if tag in BLOCKS:
            self.parts.append("\n")
        elif tag in ("td", "th"):
            self.parts.append("\t")

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
            return
        if tag in BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def project_rich_content(record):
    if not isinstance(record, dict) or not isinstance(record.get("content"), str):
        raise ValueError("Expected a typed content record")
    if record.get("format") == "text":
        result = {"text": record["content"], "links": [], "media": []}
    elif record.get("format") == "html":
        parsed = RichText()
        parsed.feed(record["content"])
        parsed.close()
        result = {"text": "".join(parsed.parts).strip("\n"), "links": parsed.links, "media": parsed.media}
    else:
        raise ValueError("Expected an explicit text or html format")
    if "source" in record:
        result["source"] = record["source"]
    return result


def main():
    if len(sys.argv) != 3:
        raise ValueError("Expected input and new private output paths")
    source, destination = map(Path, sys.argv[1:])
    result = project_rich_content(json.loads(source.read_text(encoding="utf-8")))
    serialized = json.dumps(result, ensure_ascii=False)
    with destination.open("x", encoding="utf-8") as output:
        output.write(serialized)
    print("Private rich-content projection saved.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Projection withheld: {type(error).__name__}, errno={getattr(error, 'errno', None)}.", file=sys.stderr)
        sys.exit(1)
