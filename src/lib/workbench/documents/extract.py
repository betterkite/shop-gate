"""Extract text only from a bounded OOXML workbook. Input and output use pipes."""
import io
import json
import posixpath
import re
import resource
import signal
import sys
import zipfile
from xml.etree import ElementTree as ET

MIB = 1024 * 1024


class Invalid(Exception):
    pass


class Limit(Exception):
    pass


class NoText(Exception):
    pass


def checked_xml(archive, path):
    raw = archive.read(path)
    # Only the package's UTF-8 XML dialect is supported. Never expand a DTD.
    text = raw.decode("utf-8-sig")
    if "\x00" in text or "<!DOCTYPE" in text or "<!ENTITY" in text:
        raise Invalid()
    return ET.fromstring(text)


def relationship_target(directory, target):
    if not target or "\\" in target or ":" in target or "?" in target or "#" in target:
        raise Invalid()
    path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else posixpath.join(directory, target))
    if path == ".." or path.startswith("../"):
        raise Invalid()
    return path


def relationships(archive, directory, part):
    name = posixpath.join(directory, "_rels", part + ".rels")
    result = {}
    for entry in checked_xml(archive, name):
        if entry.get("TargetMode", "Internal") != "Internal":
            continue
        ident = entry.attrib["Id"]
        if ident in result:
            raise Invalid()
        result[ident] = (entry.attrib["Type"].rsplit("/", 1)[-1], relationship_target(directory, entry.attrib["Target"]))
    return result


def rich_text(element):
    # Phonetic annotations and drawing labels are not cell values.
    return "".join(t.text or "" for t in element.findall("{*}t") + element.findall("{*}r/{*}t"))


def workbook(data, add):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 512 or sum(item.file_size for item in entries) > 16 * MIB:
            raise Limit()
        if any(item.file_size > 6 * MIB for item in entries):
            raise Limit()
        if len({item.filename for item in entries}) != len(entries) or any(item.flag_bits & 1 for item in entries):
            raise Invalid()
        # Follow internal package relationships only; never open files on disk.
        top = [p for kind, p in relationships(archive, "", "").values() if kind == "officeDocument"]
        if len(top) != 1:
            raise Invalid()
        root = checked_xml(archive, top[0])
        if root.tag.rsplit("}", 1)[-1] != "workbook":
            raise Invalid()
        rels = relationships(archive, *posixpath.split(top[0]))
        strings = []
        for kind, path in rels.values():
            if kind == "sharedStrings":
                strings = [rich_text(item) for item in checked_xml(archive, path).findall("{*}si")]
        sheets = root.findall("{*}sheets/{*}sheet")
        if len(sheets) > 64:
            raise Limit()
        cell_count = 0
        for sheet in sheets:
            if sheet.get("state", "visible") != "visible":
                continue
            ids = [v for k, v in sheet.attrib.items() if k.endswith("}id")]
            if len(ids) != 1 or ids[0] not in rels:
                raise Invalid()
            kind, path = rels[ids[0]]
            if kind == "chartsheet":
                continue
            if kind != "worksheet":
                raise Invalid()
            label = sheet.attrib["name"]
            if not (0 < len(label) <= 64) or re.search(r"[\x00-\x1f\x7f]", label):
                raise Invalid()
            prior = 0
            for row in checked_xml(archive, path).findall("{*}sheetData/{*}row"):
                number = int(row.get("r", str(prior + 1)))
                if not prior < number <= 1048576:
                    raise Invalid()
                prior = number
                values = []
                for cell in row.findall("{*}c"):
                    cell_count += 1
                    if cell_count > 100000:
                        raise Limit()
                    address = cell.get("r")
                    if address and not re.fullmatch(r"[A-Z]{1,3}" + str(number), address):
                        raise Invalid()
                    value = cell.findtext("{*}v") or ""
                    typ = cell.get("t", "n")
                    inline = cell.find("{*}is")
                    if typ == "inlineStr" and inline is not None:
                        value = rich_text(inline)
                    elif typ == "s":
                        index = int(value)
                        if not 0 <= index < len(strings):
                            raise Invalid()
                        value = strings[index]
                    elif typ == "b":
                        if value not in ("0", "1"):
                            raise Invalid()
                        value = "TRUE" if value == "1" else "FALSE"
                    if cell.find("{*}f") is not None and not value:
                        value = "（公式无缓存值）"
                    if value:
                        values.append((address + "=" if address else "") + value)
                if values:
                    add({"sheet": label, "row": number, "text": " | ".join(values)})


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (5, 6))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (384 * MIB, 384 * MIB))
    elif sys.platform == "darwin":
        # Darwin rejects finite RLIMIT_AS and RLIMIT_DATA values. ru_maxrss is in bytes here.
        def check_memory(_signal, _frame):
            if resource.getrusage(resource.RUSAGE_SELF).ru_maxrss > 384 * MIB:
                raise Limit()

        signal.signal(signal.SIGALRM, check_memory)
        signal.setitimer(signal.ITIMER_REAL, 0.1, 0.1)
    data = sys.stdin.buffer.read(MIB + 1)
    if len(data) > MIB:
        raise Limit()
    rows = []
    size = 0

    def add(row):
        nonlocal size
        text = re.sub(r"[\x00-\x1f\x7f]+", " ", row["text"]).strip()
        if not text:
            return
        size += len(text.encode("utf-8"))
        if size > MIB or len(rows) >= 20000:
            raise Limit()
        rows.append({**row, "text": text})

    if sys.argv[1:] != ["xlsx"]:
        raise Invalid()
    workbook(data, add)
    if not rows:
        raise NoText()
    sys.stdout.buffer.write(json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


if __name__ == "__main__":
    try:
        main()
    except NoText:
        sys.exit(22)
    except (Limit, MemoryError):
        sys.exit(21)
    except (Invalid, KeyError, ValueError, ET.ParseError, zipfile.BadZipFile, NotImplementedError, EOFError):
        sys.exit(20)
