#!/usr/bin/env python3
"""Optional TCP gate on one isolated device's WS upstream. Forwards opaque WS/WSS bytes."""
import argparse
import asyncio
from pathlib import Path


async def serve(args):
    active = set()
    barrier = args.wire_dir / "disconnect"

    async def copy(reader, writer):
        while chunk := await reader.read(65536):
            writer.write(chunk)
            await writer.drain()

    async def forward(reader, writer):
        peer = None
        streams = []
        active.add(writer)
        try:
            if barrier.exists():
                return
            upstream, peer = await asyncio.wait_for(
                asyncio.open_connection(args.upstream, args.port), timeout=4)
            active.add(peer)
            if barrier.exists():
                return
            streams = [asyncio.create_task(copy(reader, peer)), asyncio.create_task(copy(upstream, writer))]
            await asyncio.wait(streams, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            for task in streams:
                task.cancel()
            if streams:
                await asyncio.gather(*streams, return_exceptions=True)
            for stream in (writer, peer):
                if stream is not None:
                    active.discard(stream)
                    stream.close()

    server = await asyncio.start_server(forward, args.bind, args.listen)
    async with server:
        while True:
            if barrier.exists():
                for writer in list(active):
                    writer.transport.abort()
            (args.wire_dir / "relay.alive").touch()
            await asyncio.sleep(.05)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--wire-dir", type=Path, required=True)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--listen", type=int, required=True)
    parser.add_argument("--upstream", required=True)
    parser.add_argument("--port", type=int, required=True)
    asyncio.run(serve(parser.parse_args()))
