# nexi-native

Optional Rust helpers for the two CPU-bound jobs of the launcher that Python
handles badly. Everything here is a cache-friendly shortcut, never a
requirement: `nexi/native.py` imports `nexi_native.pyd` when it exists and
otherwise falls back to Pillow (world map) and `hashlib` (file checks).

## What is here

| Function | Replaces | Why |
|---|---|---|
| `render_isometric(height_png, block_png, tile_rgba, cols, rows, sea_level, max_height, out_png)` | `worldmap._iso_pillow` | The Python version drew each map column as four separate Pillow operations (crop → resize → new → alpha_composite): 33–46 s for a 1792×1792 save. The Rust version writes the same pixels into one RGBA buffer, ~0.6 s. |
| `sha1_files(paths)` | hashing file by file | Verifying an install means hashing thousands of small files; the time is spent waiting for the disk (and the antivirus), so they are hashed in parallel with rayon. |

Both entry points return/accept plain data, so the Python side stays simple:

```python
from nexi import native

tiles = native.tile_table(atlas_path)      # 256 averaged tile colours, RGBA
native.render_isometric(height, block, tiles, cols, rows, sea, peak, out)
digests = native.sha1_files(paths)         # same hex digests as hashlib
```

The tile averages are computed in Python with the same Pillow `LANCZOS`
1×1 resize the fallback uses, which keeps both renderers pixel-identical
(`tests/test_native.py` asserts that on a synthetic scene).

## Building

```powershell
winget install Rustlang.Rustup
rustup default stable-x86_64-pc-windows-gnu
winget install BrechtSanders.WinLibs.POSIX.UCRT -e
.\native\build.ps1
```

`build.ps1` builds the crate and copies `nexi_native.dll` to
`nexi/nexi_native.pyd`. The extension uses the `abi3-py310` interface, so one
build works for every CPython 3.10+ the launcher might run on.

Both PyInstaller specs bundle `nexi/nexi_native.pyd` when it is present; the
top-level `build.ps1` runs this script first when `cargo` is installed.
