"""A created DAG must be committed before the 201 response is sent.

The publish flow is two back-to-back requests from the browser: ``POST /dags``
and then ``POST /dags/{id}/versions``. FastAPI closes yield dependencies (and
therefore runs ``get_db``'s commit) only after the response has been sent, so a
handler that merely flushes can lose that race: the next request opens another
connection, does not see the uncommitted DAG row, and the version endpoint
answers 404. This test inspects the row from a second connection at the moment
the response starts and fails if the handler has not committed yet.
"""

from __future__ import annotations

import asyncio
import os
from typing import Any, Callable

import httpx
from sqlalchemy import create_engine, text

from app.main import app as fastapi_app


def _count_dags(engine, name: str) -> int:
    with engine.connect() as connection:
        return int(
            connection.execute(
                text("SELECT count(*) FROM dags WHERE name = :name"),
                {"name": name},
            ).scalar_one()
        )


def test_create_dag_is_committed_before_the_response_starts(client) -> None:
    engine = create_engine(os.environ["DATABASE_URL"])
    visible_at_response_start: list[int] = []
    name = "regression-create-commit"

    async def probe(scope: dict[str, Any], receive: Callable, send: Callable) -> None:
        async def send_with_probe(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start" and not visible_at_response_start:
                visible_at_response_start.append(_count_dags(engine, name))
            await send(message)

        await fastapi_app(scope, receive, send_with_probe)

    async def create() -> httpx.Response:
        transport = httpx.ASGITransport(app=probe)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://testserver"
        ) as http:
            return await http.post(
                "/dags",
                json={"name": name, "concurrency": 1},
                headers={"authorization": client.headers["authorization"]},
            )

    try:
        response = asyncio.run(create())
    finally:
        engine.dispose()

    assert response.status_code == 201, response.text
    # The probe runs before the response body is handed back, i.e. before
    # get_db can commit. A second connection must already see the row.
    assert visible_at_response_start == [1]
    dag_id = response.json()["id"]
    published = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "write",
                        "display_name": "write",
                        "operator": "bash",
                        "config": {"command": "echo hi"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert published.status_code == 201, published.text
