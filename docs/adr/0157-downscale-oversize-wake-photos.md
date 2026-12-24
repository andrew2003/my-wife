# ADR 0157: Downscale oversize wake photos in ai

Status: accepted (2026-12-24). Issue #1683. Spec: `docs/spec/30-ai.md`, `docs/spec/22-routines.md`.

## Context

`notify` takes a wake photo up to 10 MiB. Anthropic takes an image up to 10 MB of base64, about 7.5 MiB of file, so a photo in between was answered `photo_too_large` and not graded. The `ai` container has 256 MB.

## Decision

`ai` downscales a photo only when it is over the provider's limit: upright by its EXIF orientation, at most 2048 px on the longer side, JPEG quality 85, no metadata. The result exists in memory only and is wiped after the call. A kept failing photo is still the original.

The library is `sharp` (libvips, prebuilt binaries, already a development dependency of the repository). A decoder written in JavaScript holds the whole bitmap (200 MB for 50 megapixels); libvips shrinks a baseline JPEG while decoding it and reads a plain PNG row by row.

Bounds (transport limits, not settings):

| Bound | Value |
|---|---|
| Pixels of a baseline JPEG | 50,000,000 |
| Pixels of a progressive JPEG, PNG or WebP | 13,000,000 |
| Interlaced PNG | refused (libvips may write it to a temporary file) |
| Decodes at a time | 1 |
| libvips threads and cache | 1 thread, no cache |
| Time per decode | 3 seconds |

A photo outside the bounds, corrupt, or still over the limit is answered `photo_too_large` as before. The penalty rule for it and the 10 MiB stop of `notify` do not change.

## Cost

Measured on 2026-12-24 in the service image (node:22-alpine, x64) with a 256 MB memory limit, one 9.9 MiB photo per fresh container, container memory peak. Idle was 74 to 80 MiB.

| Photo | Peak MiB |
|---|---|
| Baseline JPEG, 50 MP (4:2:0, 4:4:4, rotated) | 157 to 164 |
| PNG, 13 MP (RGB, RGBA rotated, 16 bit) | 137 to 163 |
| WebP, 13 MP (lossy, lossless) | 164 to 169 |
| Progressive JPEG 4:4:4, 13 MP | 212 |

No run was stopped for memory, and each took under 0.5 seconds. `sharp` adds about 19 MB to the image per C library; the current install keeps both the musl and the glibc build, about 37 MB in total. The library is loaded on the first oversize photo.

## Consequences

The measurements are of one upload at a time. The upload budget (`upload-budget.ts`) still lets evidence files of up to about 30 MiB be held while a wake photo is decoded; with a progressive 13 MP photo that would leave little of the 256 MB. That combination was not measured.
