"""Loopback socket adapter for the disposable hosted test. No public listener."""

import asyncio


async def copy(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()


async def connect(reader, writer):
    try:
        upstream, relay = await asyncio.open_unix_connection("/relay/models.sock")
        try:
            tasks = [asyncio.create_task(copy(reader, relay)), asyncio.create_task(copy(upstream, writer))]
            _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            relay.close()
    except OSError:
        pass
    finally:
        writer.close()


async def main():
    async with await asyncio.start_server(connect, "127.0.0.1", 9011) as server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
