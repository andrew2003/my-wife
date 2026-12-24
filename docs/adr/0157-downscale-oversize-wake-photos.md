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

A photo outside the bounds, corrupt, or still over the limit is answered `photo_too_large` as before. A failure of ours is not (see the amendment below). The penalty rule for it and the 10 MiB stop of `notify` do not change.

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

The measurements above are of one upload at a time. Uploads held beside a decode are covered by the amendment below.

## Amendment 2026-12-25 (#1708)

With 20 MiB of kept failing photos, three evidence files of 10 MiB held and a progressive 13 MP photo of 9.9 MiB, the container was OOM-killed. Two changes:

1. A wake photo body over 10 MiB, the only kind that may be downscaled, is held with no other upload: it waits for the others to end (8 s, then 503 `busy`), and other uploads wait while it is received, decoded and graded.
2. `ai` collects garbage right before the decode, which frees what is left of the request body and of finished uploads.

Each is needed: without the first, the container was still OOM-killed when evidence files arrived during the decode.

Uploads that arrive while such a photo waits do not overtake it. If it is still answered `busy` after the retries of `notify`, `notify` reports it as `photo_too_large`, so it excuses nothing.

Only a failure to load the library is answered 502 `grading_failed` (`downscale_unavailable`). A decode that times out or runs out of memory can be caused by the photo, so it is answered `photo_too_large`. All three log their fixed code (`downscale_timeout`, `downscale_out_of_memory`, `downscale_unavailable`). Timeout and memory errors are recognised by the wording of sharp and libvips, for the log only.

An upload held alone keeps the others out until its grading ends (up to about 20 s), longer than an evidence read waits (15 s), so such a read can be answered `busy`.

Measured in `node:22-alpine` with `--memory=256m`, 2 CPUs and the production Node flags, running `createApp` with a fake provider (no NATS or database). Kept store full, three 10 MiB evidence reads held before the photo or arriving 0 to 700 ms after it. Highest non-reclaimable memory (anon, shmem, socket and kernel, sampled every 5 ms): 216 MiB. The cgroup peak, which includes file cache, reached 256 MiB in some runs without a kill.

Not measured: real chat or provider traffic, other work of the service (chat, template reads) at the same moment, and photos with real content at 13 MP.
