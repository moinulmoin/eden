import gzip
import sys
import tarfile


with open(sys.argv[1], "rb") as file:
    needles = file.read().removesuffix(b"\n").split(b"\n")
overlap = max(map(len, needles)) - 1
found = False


def scan(reader):
    global found
    tail = b""
    while chunk := reader.read(1024 * 1024):
        block = tail + chunk
        if any(needle in block for needle in needles):
            found = True
        tail = block[-overlap:] if overlap else b""


with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
    for entry in archive:
        if any(needle in entry.name.encode() for needle in needles):
            found = True
        if entry.isfile():
            with archive.extractfile(entry) as reader:
                prefix = reader.peek(4)
                if prefix.startswith(b"\x1f\x8b"):
                    with gzip.GzipFile(fileobj=reader) as layer:
                        scan(layer)
                elif prefix.startswith(b"\x28\xb5\x2f\xfd"):
                    sys.exit(2)
                else:
                    scan(reader)

scan(sys.stdin.buffer)
sys.exit(3 if found else 0)
