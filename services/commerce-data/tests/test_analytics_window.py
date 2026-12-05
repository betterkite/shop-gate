"""Exercise the legacy Agent's dated HTTP queries against real PostgreSQL facts."""

import os
from datetime import UTC, date, datetime
from pathlib import Path

import psycopg
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from shopgate_commerce_data import analytics
from shopgate_commerce_data.import_cli import replace_synthetic_analytics_dataset
from shopgate_commerce_data.routers.commerce import create_commerce_router
from shopgate_commerce_data.synthetic import synthetic_analytics_dataset

MODULES = (
    "overview",
    "lifecycle",
    "retention",
    "profit",
    "channel-campaign",
    "inventory",
    "replenishment",
    "price-elasticity",
)


def test_dated_analytics_routes_filter_the_facts_before_aggregation(monkeypatch):
    url = os.environ["SHOPGATE_LEDGER_TEST_DATABASE_URL"]
    assert url.startswith("postgresql://ledger_test_admin@127.0.0.1:")
    app = FastAPI()
    app.include_router(create_commerce_router())
    client = TestClient(app)
    end = datetime(2025, 3, 14, tzinfo=UTC)
    dataset_id = "scope-test"
    with (
        psycopg.connect(url, autocommit=True, row_factory=dict_row) as db,
        db.transaction(force_rollback=True),
    ):
        assert db.execute("SELECT to_regnamespace('commerce') AS n").fetchone()["n"] is None
        for file in sorted((Path(__file__).resolve().parents[3] / "sqls").glob("[0-9]*.sql")):
            db.execute(file.read_text().replace("CREATE EXTENSION IF NOT EXISTS timescaledb;", ""))
        for name, seed in ((dataset_id, 82), ("other-dataset", 14)):
            facts = synthetic_analytics_dataset(80, 20, 14, seed, dataset_id=name, end_day=end)
            replace_synthetic_analytics_dataset(db, facts)
            if name == dataset_id:
                primary = facts

        async def query(statement, params=()):
            return db.execute(statement, params).fetchall()

        monkeypatch.setattr(analytics, "fetch_all", query)
        db.execute("SET LOCAL TIME ZONE 'America/Los_Angeles'")
        for first, last in ((1, 14), (6, 10), (14, 14), (17, 19)):
            start, stop = date(2025, 3, first), date(2025, 3, last)
            scope = {"start": start.isoformat(), "end": stop.isoformat()}
            results = {}
            for name in MODULES:
                response = client.get(
                    f"/api/v1/commerce/analytics/{name}", params={"dataset_id": dataset_id, **scope}
                )
                assert response.status_code == 200
                results[name] = response.json()
                assert results[name]["analysis_window"] == scope
            if first > end.day:
                assert all(body["status"] == "no_data" for body in results.values())
                continue
            orders = [r for r in primary["orders"] if start <= r["ordered_at"].date() <= stop]
            count = len({row["order_id"] for row in orders})
            assert (
                results["overview"]["metrics"]["orders"]
                == results["profit"]["total"]["orders"]
                == count
            )
            first_orders = {}
            for order in primary["orders"]:
                buyer, paid = order["user_id"], order["ordered_at"].date()
                first_orders[buyer] = min(first_orders.get(buyer, paid), paid)
            assert results["retention"]["summary"]["buyer_count"] == sum(
                start <= first_paid <= stop for first_paid in first_orders.values()
            )
            assert sum(row["orders"] for row in results["channel-campaign"]["metrics"]) == count
            inventory = [r for r in primary["inventories"] if start <= r["snapshot_date"] <= stop]
            assert sum(r["sold_units"] for r in results["inventory"]["items"]) == sum(
                row["sold_qty"] for row in inventory
            )
            assert all(r["snapshot_date"] == scope["end"] for r in results["inventory"]["items"])
            (experiment,) = results["price-elasticity"]["experiment_results"]
            for group in ("control", "treatment"):
                rows = [
                    r
                    for r in primary["price_experiment_observations"]
                    if start <= r["observation_date"] <= stop and r["variant"] == group
                ]
                assert experiment[group + "_exposed_users"] == sum(r["exposed_users"] for r in rows)
                assert experiment[group + "_purchasers"] == sum(r["purchasers"] for r in rows)
            assert experiment["observation_days"] == last - first + 1
            assert sum(row["orders"] for row in results["lifecycle"]["items"]) == count
            assert results["replenishment"]["item_count"] == results["inventory"]["item_count"]
        # A trading day can have orders but no price experiment observations.
        db.execute(
            "DELETE FROM commerce.dataset_price_experiment_observations "
            "WHERE dataset_id=%s AND observation_date=%s",
            (dataset_id, end.date()),
        )
        without_experiment = client.get(
            "/api/v1/commerce/analytics/price-elasticity",
            params={"dataset_id": dataset_id, "start": end.date(), "end": end.date()},
        ).json()
        assert without_experiment["experiment_results"] == []
        assert any(row["orders"] for row in without_experiment["price_band_comparison"])
        base = "/api/v1/commerce/analytics/overview"
        unscoped = client.get(base, params={"dataset_id": dataset_id}).json()
        assert "analysis_window" not in unscoped
        assert unscoped["metrics"]["orders"] == len({r["order_id"] for r in primary["orders"]})
        invalid = {"dataset_id": dataset_id, "start": "2025-03-10"}
        assert client.get(base, params=invalid).status_code == 400
        assert client.get(base, params={**invalid, "end": "2025-03-01"}).status_code == 400


def test_inventory_shop_ranking_and_selected_previous_period(monkeypatch):
    from shopgate_commerce_data import retail

    url = os.environ["SHOPGATE_LEDGER_TEST_DATABASE_URL"]
    assert url.startswith("postgresql://ledger_test_admin@127.0.0.1:")
    app = FastAPI()
    app.include_router(create_commerce_router())
    client = TestClient(app)
    with (
        psycopg.connect(url, autocommit=True, row_factory=dict_row) as db,
        db.transaction(force_rollback=True),
    ):
        assert db.execute("SELECT to_regnamespace('commerce') AS n").fetchone()["n"] is None
        for file in sorted((Path(__file__).resolve().parents[3] / "sqls").glob("[0-9]*.sql")):
            db.execute(file.read_text().replace("CREATE EXTENSION IF NOT EXISTS timescaledb;", ""))
        db.execute("INSERT INTO commerce.shops (shop_id,name) VALUES (1,'A'),(2,'B')")
        db.execute("INSERT INTO commerce.categories (category_id,name) VALUES (9,'家居')")
        db.execute("""
            INSERT INTO commerce.items (item_id,category_id,title,shop_id,price,stock)
            SELECT i,9,'商品'||i,CASE WHEN i=15 THEN 2 ELSE 1 END,10,i*10
            FROM generate_series(1,15) i
        """)
        db.execute("""
            INSERT INTO commerce.daily_item_metrics (stat_date,item_id,category_id,buy,pv)
            SELECT '2026-09-09',i,9,CASE WHEN i=13 THEN 0 ELSE 9 END,
                CASE WHEN i=12 THEN 0 ELSE 90 END FROM generate_series(1,15) i WHERE i<>14
        """)
        db.execute("""
            INSERT INTO commerce.daily_item_metrics (stat_date,item_id,category_id,buy,pv)
            VALUES ('2026-08-31',11,9,2,20),('2026-08-31',12,9,4,80)
        """)

        async def query(statement, params=()):
            return db.execute(statement, params).fetchall()

        monkeypatch.setattr(retail, "fetch_all", query)
        path = "/api/v1/commerce/inventory-risk"
        scope = {"start": "2026-09-01", "end": "2026-09-09", "shop_id": 1}
        top = client.get(path, params={**scope, "limit": 10})
        assert top.status_code == 200, top.text
        payload = top.json()
        assert [r["item_id"] for r in payload["items"]] == list(range(12, 2, -1))
        assert payload["health"]["total_items"] == 14
        assert payload["health"]["unknown_sales_items"] == payload["health"]["stagnant_items"] == 1
        assert payload["stock_as_of"] is None
        assert payload["items"][0]["buy_conversion"] is None
        previous = client.get(path, params={
            **scope, "start": "2026-08-23", "end": "2026-08-31", "item_id": [11, 12],
        }).json()
        assert previous["health"]["total_items"] == 2
        assert [(r["item_id"], r["sold"], r["buy_conversion"]) for r in previous["items"]] == [
            (11, 2, 0.1), (12, 4, 0.05),
        ]
        empty = client.get(path, params={**scope, "item_id": 15}).json()
        assert empty["items"] == [] and empty["health"]["total_items"] == 0
