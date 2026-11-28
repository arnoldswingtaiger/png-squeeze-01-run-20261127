# Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/arnoldswingtaiger/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/arnoldswingtaiger/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for
[make.fun's png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
one program that rewrites every 1280×720 RGBA screenshot of a set as a PNG
in as few bytes as it can, pixel for pixel, with no other chunk than IHDR,
PLTE, tRNS, IDAT and IEND.

How it works (`main.ts`, Node built-ins only, no dependencies):

- Decodes each input PNG (its own CRC-checked chunk reader and row
  unfilters) back to RGBA samples.
- Analyses the image: how many distinct colours it holds, whether every
  pixel is grey, whether every pixel is opaque, and whether a single
  fully-transparent value can stand in for an alpha channel via tRNS.
- Tries every exact representation that fits: a palette (ordered by colour
  count, and again by luminance, transparent entries first) when the image
  holds at most 256 colours; grey, grey-plus-alpha, RGB or RGBA samples
  otherwise, with a tRNS key where one exists.
- For each representation it tries seven ways of filtering the rows — the
  five fixed PNG filters, a minimum-sum choice per row, a fewest-distinct-
  byte-pairs choice per row, and a brute-force choice per row that keeps
  whichever filter's bytes compress smallest at zlib level 4 given the
  32 KiB written just before the row — and screens each candidate by
  actually compressing it with zlib at level 6, keeping the smallest.
- Re-encodes the winner under several zlib settings (levels 7–9, memory
  levels 8–9, default/filtered/RLE/Huffman-only strategies) and keeps the
  smallest stream.

Everything is deterministic: fixed iteration orders, fixed tie-breaks, no
clock, no randomness, no network. Two runs write the same bytes.

Practice-set result (kit scorer, 8 instances): score **705,347** — every
instance exact, all eight answered — against the house baseline
fixed-paeth 1.0.0 at 420,399. Total output 613,032 bytes vs the baseline's
786,801. One run takes about 16 seconds for the whole set, inside the
60-second wall.
