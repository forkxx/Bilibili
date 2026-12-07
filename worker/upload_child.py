"""Executa stream_gears.upload num processo separado (chamado por run.py).

Uso: python upload_child.py <args.json> <arquivo_de_erro>
"""

import json
import sys
import traceback

import stream_gears


def main() -> int:
    args_file, err_file = sys.argv[1], sys.argv[2]
    with open(args_file, encoding="utf-8") as f:
        kwargs = json.load(f)
    line = kwargs.pop("line", None)
    if line:
        kwargs["line"] = getattr(stream_gears.UploadLine, line)
    try:
        stream_gears.upload(**kwargs)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        with open(err_file, "w", encoding="utf-8") as f:
            f.write(str(e))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
