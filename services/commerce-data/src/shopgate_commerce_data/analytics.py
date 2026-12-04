"""P28 电商经营分析能力（基于 dataset_* 扩展数据集）。

所有函数先读取数据集契约，再返回结果和限制说明。扩展数据可以支撑演示分析，
但不能把合成订单、成本、渠道归因或库存快照描述成真实业务事实。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from math import ceil, erfc, sqrt
from typing import Any
from urllib.parse import quote

from shopgate_commerce_data.retail import fetch_all, funnel_stages

ANALYTICS_LIMITATIONS = [
    "用户画像、渠道/活动归因、成本、退款、履约和库存快照均为合成字段",
    "订单由合成 buy 事件派生，不能用于真实收入确认或财务结算",
    "渠道和活动指标是确定性模拟，不代表广告平台回传或实验结果",
    "库存可售天数是演示计算，不能单独替代真实补货决策",
]

ANALYTICS_SCOPE_DIMENSIONS = {"item", "category", "channel", "campaign"}
ITEM_SCOPE_DIMENSIONS = {"item", "category"}
USER_PROFILE_STRATIFICATION_FIELDS = {
    "member_level": "p.member_level",
    "city_tier": "p.city_tier",
    "age_band": "p.age_band",
}


def _number(value: Any) -> float:
    return float(value or 0)


def _two_proportion_evidence(
    control_purchasers: int,
    control_exposed_users: int,
    treatment_purchasers: int,
    treatment_exposed_users: int,
) -> dict[str, Any]:
    """Return an auditable approximation for a two-group conversion comparison.

    This is deliberately limited to a two-proportion z-test and a Wald interval.
    It describes the observed difference; it does not establish random assignment
    or turn synthetic observations into a causal claim.
    """

    control_n = max(int(control_exposed_users), 0)
    treatment_n = max(int(treatment_exposed_users), 0)
    control_x = min(max(int(control_purchasers), 0), control_n)
    treatment_x = min(max(int(treatment_purchasers), 0), treatment_n)
    control_rate = control_x / control_n if control_n else 0.0
    treatment_rate = treatment_x / treatment_n if treatment_n else 0.0
    lift = treatment_rate - control_rate
    minimum_sample = min(control_n, treatment_n)
    sample_status = "adequate" if minimum_sample >= 30 else "small_sample"

    pooled_n = control_n + treatment_n
    pooled_rate = (control_x + treatment_x) / pooled_n if pooled_n else 0.0
    pooled_variance = pooled_rate * (1 - pooled_rate) * (
        (1 / control_n if control_n else 0.0)
        + (1 / treatment_n if treatment_n else 0.0)
    )
    standard_error = sqrt(pooled_variance) if pooled_variance > 0 else 0.0
    z_score = lift / standard_error if standard_error > 0 else None
    p_value = erfc(abs(z_score) / sqrt(2)) if z_score is not None else None

    interval_variance = (
        (control_rate * (1 - control_rate) / control_n if control_n else 0.0)
        + (treatment_rate * (1 - treatment_rate) / treatment_n if treatment_n else 0.0)
    )
    interval_error = 1.96 * sqrt(interval_variance)
    ci_low = lift - interval_error
    ci_high = lift + interval_error
    statistically_significant = (
        sample_status == "adequate" and p_value is not None and p_value < 0.05
    )
    significance_status = (
        "significant"
        if statistically_significant
        else "small_sample"
        if sample_status == "small_sample"
        else "not_significant"
    )
    return {
        "absolute_conversion_lift": round(lift, 6),
        "absolute_conversion_lift_ci_low": round(ci_low, 6),
        "absolute_conversion_lift_ci_high": round(ci_high, 6),
        "confidence_level": 0.95,
        "p_value": round(p_value, 8) if p_value is not None else None,
        "z_score": round(z_score, 6) if z_score is not None else None,
        "sample_status": sample_status,
        "significance_status": significance_status,
    }


def _benjamini_hochberg(
    p_values: list[float | None],
) -> list[float | None]:
    """Adjust comparable p-values with the Benjamini-Hochberg FDR procedure."""

    indexed = sorted(
        ((index, value) for index, value in enumerate(p_values) if value is not None),
        key=lambda pair: pair[1],
    )
    adjusted: list[float | None] = [None] * len(p_values)
    if not indexed:
        return adjusted
    total = len(indexed)
    running_min = 1.0
    for rank, (index, value) in reversed(list(enumerate(indexed, start=1))):
        running_min = min(running_min, float(value) * total / rank)
        adjusted[index] = round(min(running_min, 1.0), 8)
    return adjusted


def _iso(value: Any) -> Any:
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return value


def _normalize_scope(
    dimension: str | None,
    value: str | None,
    *,
    supported: set[str] = ANALYTICS_SCOPE_DIMENSIONS,
) -> tuple[str | None, str | None, int | str | None]:
    """Validate a workbench filter before interpolating its trusted column name."""

    if (dimension is None) != (value is None):
        raise ValueError("筛选必须同时提供 dimension 和 value")
    if dimension is None or value is None:
        return None, None, None
    if dimension not in supported:
        labels = {"item": "商品", "category": "类目", "channel": "渠道", "campaign": "活动"}
        raise ValueError(
            f"当前分析不支持按{labels.get(dimension, dimension)}筛选"
        )
    if not value.strip():
        raise ValueError("筛选值不能为空")
    if dimension in ITEM_SCOPE_DIMENSIONS:
        try:
            normalized_value: int | str = int(value)
        except ValueError as error:
            raise ValueError("商品或类目筛选值必须是数字") from error
    else:
        normalized_value = value
    return dimension, value, normalized_value


def _order_scope(
    dimension: str | None,
    value: str | None,
    *,
    order_alias: str = "o",
    item_alias: str = "i",
    supported: set[str] = ANALYTICS_SCOPE_DIMENSIONS,
) -> tuple[str, tuple[int | str, ...], dict[str, Any]]:
    normalized_dimension, original_value, normalized_value = _normalize_scope(
        dimension, value, supported=supported
    )
    if normalized_dimension is None or normalized_value is None:
        return "", (), {"dimension": None, "value": None, "applied": True}
    column_alias = item_alias if normalized_dimension in ITEM_SCOPE_DIMENSIONS else order_alias
    column = "item_id" if normalized_dimension == "item" else (
        "category_id" if normalized_dimension == "category" else f"{normalized_dimension}_id"
    )
    return (
        f" AND {column_alias}.{column} = %s",
        (normalized_value,),
        {
            "dimension": normalized_dimension,
            "value": original_value,
            "applied": True,
        },
    )


@dataclass(frozen=True)
class AnalysisWindow:
    start: date
    end: date

    def as_dict(self) -> dict[str, str]:
        return {"start": self.start.isoformat(), "end": self.end.isoformat()}


def _date_filter(
    window: AnalysisWindow | None, column: str, *, timestamp: bool = False, as_of: bool = False
) -> tuple[str, tuple[date, ...]]:
    """Apply inclusive business dates. Column names are literals supplied by the queries."""
    if window is None:
        return "", ()
    if timestamp:
        before = f" AND {column} < ((%s::date + 1)::timestamp AT TIME ZONE 'UTC')"
        after = f" AND {column} >= (%s::date::timestamp AT TIME ZONE 'UTC')"
    else:
        before = f" AND {column} <= %s"
        after = f" AND {column} >= %s"
    if as_of:
        return before, (window.end,)
    return after + before, (window.start, window.end)


async def _contract(dataset_id: str) -> dict[str, Any]:
    rows = await fetch_all(
        """
        SELECT dataset_id, version, source_kind, source_name, schema_version,
               window_start, window_end, generation_seed, row_counts,
               synthetic_fields, limitations, generation_rule
        FROM commerce.dataset_contracts
        WHERE dataset_id = %s
        """,
        (dataset_id,),
    )
    if not rows:
        raise ValueError(f"数据集不存在：{dataset_id}")
    row = rows[0]
    return {key: _iso(value) for key, value in row.items()}


async def analytics_dataset_meta(dataset_id: str) -> dict[str, Any]:
    """Return the window and scale for one isolated analytics dataset."""

    contract = await _contract(dataset_id)
    rows = await fetch_all(
        """
        SELECT MIN(event_ts) AS first_event_ts,
               MAX(event_ts) AS last_event_ts,
               COUNT(*) AS event_count,
               COUNT(DISTINCT user_id) AS user_count,
               COUNT(DISTINCT item_id) AS item_count,
               COUNT(DISTINCT category_id) AS category_count,
               COUNT(DISTINCT source) AS source_count
        FROM commerce.dataset_behavior_events
        WHERE dataset_id = %s
        """,
        (dataset_id,),
    )
    row = rows[0] if rows else {}
    return {
        "dataset_id": dataset_id,
        "first_event_ts": _iso(row.get("first_event_ts")) or contract.get("window_start"),
        "last_event_ts": _iso(row.get("last_event_ts")) or contract.get("window_end"),
        "event_count": row.get("event_count", 0),
        "user_count": row.get("user_count", 0),
        "item_count": row.get("item_count", 0),
        "category_count": row.get("category_count", 0),
        "source_count": row.get("source_count", 0),
        "behavior_source": contract.get("source_name"),
        "source_kind": contract.get("source_kind"),
        "synthetic_fields": contract.get("synthetic_fields", []),
        "window_start": contract.get("window_start"),
        "window_end": contract.get("window_end"),
    }


def _response(
    dataset_id: str, contract: dict[str, Any], *, period: AnalysisWindow | None = None,
    **payload: Any,
) -> dict[str, Any]:
    if period is not None:
        payload["analysis_window"] = period.as_dict()
        first = date.fromisoformat(str(contract["window_start"]))
        last = date.fromisoformat(str(contract["window_end"]))
        if period.end < first or period.start > last:
            payload = {
                "analysis_window": period.as_dict(),
                "status": "no_data",
                "explanation": "所选日期与数据集覆盖日期没有交集。",
            }
        elif period.start < first or period.end > last:
            payload["coverage_note"] = f"数据集仅覆盖 {first} 至 {last}。"
    return {
        "dataset_id": dataset_id,
        "contract": contract,
        "synthetic": True,
        "limitations": ANALYTICS_LIMITATIONS,
        **payload,
    }


def classify_rfm(recency_days: int, frequency: int, monetary: float, monetary_p75: float) -> str:
    """用用户能理解的标签解释 RFM，而不是暴露分析术语。"""

    if recency_days > 21:
        return "流失风险"
    if frequency >= 5 and monetary >= monetary_p75:
        return "高价值"
    if frequency <= 1 and recency_days <= 14:
        return "新近购买"
    return "稳定复购"


RFM_SEGMENTS = frozenset({"流失风险", "高价值", "新近购买", "稳定复购"})


def inventory_health_label(
    closing_stock: int, average_daily_sold: float, days_cover: float | None
) -> str:
    if closing_stock <= 0:
        return "缺货风险"
    if average_daily_sold <= 0:
        return "有库存但无销量"
    if days_cover is not None and days_cover > 45:
        return "库存积压"
    return "库存正常"


INVENTORY_HEALTH_LABELS = ("库存正常", "库存积压", "缺货风险", "有库存但无销量")
REPLENISHMENT_PRIORITIES = (
    "优先评估补货",
    "建议评估补货",
    "暂不建议补货",
    "无销量先观察",
)
PRICE_BANDS = ("0-50", "50-200", "200-500", "500-1000", "1000+")


LIFECYCLE_STAGES = ("未启动", "成长期", "稳定期", "衰退风险")


def classify_lifecycle_stage(
    window_start: date,
    window_end: date,
    first_order: date | None,
    last_order: date | None,
) -> tuple[str, int | None, int | None]:
    """根据购买活跃度返回用户可理解的商品经营阶段。"""

    if first_order is None or last_order is None:
        return "未启动", None, None
    active_days = (last_order - first_order).days + 1
    days_since_last = (window_end - last_order).days
    if days_since_last > 14:
        return "衰退风险", active_days, days_since_last
    if (first_order - window_start).days >= max((window_end - window_start).days - 14, 0):
        return "成长期", active_days, days_since_last
    if active_days >= 14:
        return "稳定期", active_days, days_since_last
    return "成长期", active_days, days_since_last


async def analytics_overview(
    dataset_id: str,
    dimension: str | None = None,
    value: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    scope_clause, scope_params, scope = _order_scope(dimension, value)
    contract = await _contract(dataset_id)
    period_clause, period_params = _date_filter(window, "o.ordered_at", timestamp=True)
    rows = await fetch_all(
        """
        SELECT COUNT(DISTINCT o.order_id) AS orders,
               COUNT(DISTINCT o.user_id) AS buyers,
               COUNT(DISTINCT o.item_id) AS sold_items,
               COALESCE(SUM(o.quantity), 0) AS units,
               COALESCE(SUM(o.quantity * o.selling_price), 0) AS gross_sales,
               COALESCE(SUM(o.refund_amount), 0) AS refunds,
               COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales
        FROM commerce.dataset_orders o
        JOIN commerce.dataset_item_economics i
          ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
        WHERE o.dataset_id = %s
        """
        + period_clause
        + scope_clause
        + """
        """,
        (dataset_id, *period_params, *scope_params),
    )

    quality = await fetch_all(
        """
        SELECT severity, issue_count, checked_rows, created_at
        FROM commerce.data_quality_scans
        WHERE universe_id = %s AND scope = 'analytics_dataset'
        ORDER BY created_at DESC
        LIMIT 1
        """,
        (dataset_id,),
    )
    row = rows[0] if rows else {}
    integer_metrics = {"orders", "buyers", "sold_items", "units"}
    metrics = {
        key: int(value or 0) if key in integer_metrics else round(_number(value), 2)
        for key, value in row.items()
    }
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metrics=metrics,
        **({"quality_scope": "整套数据最近一次质量检查"} if window else {}),
        quality=quality[0] if quality else {"severity": "unknown", "issue_count": None},
    )


async def analytics_trend(
    dataset_id: str,
    dimension: str | None = None,
    value: str | None = None,
    filter_dimension: str | None = None,
    filter_value: str | None = None,
    start: str | None = None,
    end: str | None = None,
    *, include_funnel: bool = False,
) -> dict[str, Any]:
    """Return a daily trend that follows the optional workbench drilldown scope."""

    allowed_dimensions = {"item", "category", "channel", "campaign"}
    if (dimension is None) != (value is None):
        raise ValueError("趋势筛选必须同时提供 dimension 和 value")
    if dimension is not None and dimension not in allowed_dimensions:
        raise ValueError("趋势筛选只支持商品、类目、渠道或活动")
    filter_dimension, filter_value, filter_normalized = _normalize_scope(
        filter_dimension,
        filter_value,
        supported=ITEM_SCOPE_DIMENSIONS,
    )
    contract = await _contract(dataset_id)
    contract_start = date.fromisoformat(str(contract["window_start"]))
    contract_end = date.fromisoformat(str(contract["window_end"]))
    if (start is None) != (end is None):
        raise ValueError("趋势日期范围必须同时提供 start 和 end")
    try:
        selected_start = contract_start if start is None else date.fromisoformat(start)
        selected_end = contract_end if end is None else date.fromisoformat(end)
    except ValueError as error:
        raise ValueError("趋势日期范围必须使用 YYYY-MM-DD 格式") from error
    if selected_start > selected_end:
        raise ValueError("趋势日期范围的开始日期不能晚于结束日期")
    if selected_start < contract_start or selected_end > contract_end:
        window_label = f"{contract_start.isoformat()} 至 {contract_end.isoformat()}"
        raise ValueError(
            f"趋势日期必须在数据集窗口 {window_label} 内"
        )
    requested_window = start is not None and end is not None

    behavior_clause = ""
    behavior_date_clause = " AND event_ts::date >= %s AND event_ts::date <= %s"
    behavior_params: list[Any] = [dataset_id, selected_start, selected_end]
    order_clause = ""
    order_date_clause = " AND o.ordered_at::date >= %s AND o.ordered_at::date <= %s"
    order_params: list[Any] = [dataset_id, selected_start, selected_end]
    order_join = ""
    if dimension in {"item", "category"} and value is not None:
        try:
            numeric_value = int(value)
        except ValueError as error:
            raise ValueError("商品或类目趋势筛选值必须是数字") from error
        behavior_column = "item_id" if dimension == "item" else "category_id"
        behavior_clause = f" AND {behavior_column} = %s"
        behavior_params.append(numeric_value)
        if dimension == "category":
            order_join = (
                " JOIN commerce.dataset_item_economics i"
                " ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id"
            )
            order_clause = " AND i.category_id = %s"
        else:
            order_clause = " AND o.item_id = %s"
        order_params.append(numeric_value)
    elif dimension in {"channel", "campaign"} and value is not None:
        order_column = "channel_id" if dimension == "channel" else "campaign_id"
        order_clause = f" AND o.{order_column} = %s"
        order_params.append(value)

    if filter_dimension and filter_normalized is not None:
        if filter_dimension == "category":
            order_join = (
                " JOIN commerce.dataset_item_economics i"
                " ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id"
            )
            order_clause += " AND i.category_id = %s"
        else:
            order_clause += " AND o.item_id = %s"
        order_params.append(filter_normalized)
        if dimension == "item" and filter_dimension == "category":
            behavior_clause += " AND category_id = %s"
            behavior_params.append(filter_normalized)
        elif dimension == "category" and filter_dimension == "item":
            behavior_clause += " AND item_id = %s"
            behavior_params.append(filter_normalized)

    behavior_rows: list[dict[str, Any]] = []
    if dimension not in {"channel", "campaign"}:
        behavior_rows = await fetch_all(
            f"""
            SELECT event_ts::date AS stat_date,
                   COUNT(*) FILTER (WHERE behavior_type = 'pv') AS pv,
                   COUNT(*) FILTER (WHERE behavior_type = 'fav') AS fav,
                   COUNT(*) FILTER (WHERE behavior_type = 'cart') AS cart,
                   COUNT(*) FILTER (WHERE behavior_type = 'buy') AS buy
            FROM commerce.dataset_behavior_events
            WHERE dataset_id = %s{behavior_date_clause}{behavior_clause}
            GROUP BY event_ts::date
            ORDER BY stat_date
            """,
            tuple(behavior_params),
        )
    order_rows = await fetch_all(
        """
        SELECT o.ordered_at::date AS stat_date,
               COUNT(DISTINCT order_id) AS orders,
               COALESCE(SUM(quantity * selling_price - refund_amount), 0) AS net_sales
        FROM commerce.dataset_orders o
        """
        + order_join
        + f"""
        WHERE o.dataset_id = %s{order_date_clause}{order_clause}
        GROUP BY o.ordered_at::date
        ORDER BY stat_date
        """,
        tuple(order_params),
    )

    behavior_by_date = {str(row["stat_date"]): row for row in behavior_rows}
    orders_by_date = {str(row["stat_date"]): row for row in order_rows}
    rows: list[dict[str, Any]] = []
    cursor = selected_start
    while cursor <= selected_end:
        date_key = cursor.isoformat()
        behavior = behavior_by_date.get(date_key, {})
        orders = orders_by_date.get(date_key, {})
        rows.append({
            "stat_date": date_key,
            "pv": int(behavior.get("pv") or 0),
            "fav": int(behavior.get("fav") or 0),
            "cart": int(behavior.get("cart") or 0),
            "buy": int(behavior.get("buy") or 0),
            "orders": int(orders.get("orders") or 0),
            "net_sales": round(_number(orders.get("net_sales")), 2),
        })
        cursor += timedelta(days=1)

    payload: dict[str, Any] = {
        "filter": {
            "dimension": dimension,
            "value": value,
            **(
                {"filter_dimension": filter_dimension, "filter_value": filter_value}
                if filter_dimension and filter_value
                else {}
            ),
        },
        "metric_definition": {
            "pv": "页面浏览事件数；渠道/活动筛选未采集行为事件归因时为 0",
            "buy": "购买行为事件数",
            "orders": "订单数",
            "net_sales": "合成成交价减合成退款",
        },
        "window": {
            "start": selected_start.isoformat(),
            "end": selected_end.isoformat(),
        },
        "rows": rows,
    }
    if include_funnel and dimension not in {"channel", "campaign"}:
        stages = await fetch_all(
            "SELECT behavior_type, COUNT(*) AS events, COUNT(DISTINCT user_id) AS users "
            "FROM commerce.dataset_behavior_events WHERE dataset_id = %s"
            + behavior_date_clause + behavior_clause + " GROUP BY behavior_type",
            tuple(behavior_params),
        )
        users = {r["behavior_type"]: int(r["users"]) for r in stages}
        payload["unique_users"] = users
        payload["stages"] = funnel_stages({r["behavior_type"]: r["events"] for r in stages}, users)
    context_view = "drilldown" if dimension is not None and value is not None else "trend"
    context_url = (
        f"/analytics-workbench?view={context_view}&dataset_id={quote(dataset_id)}"
        + (
            f"&dimension={quote(dimension)}&value={quote(value)}"
            if dimension is not None and value is not None
            else ""
        )
        + (
            f"&filter_dimension={quote(filter_dimension)}&filter_value={quote(filter_value)}"
            if filter_dimension and filter_value
            else ""
        )
        + (
            f"&start={quote(selected_start.isoformat())}&end={quote(selected_end.isoformat())}"
            if requested_window
            else ""
        )
    )
    payload["context_url"] = context_url
    return _response(dataset_id, contract, **payload)


async def item_behavior_metrics(dataset_id: str, limit: int = 20) -> dict[str, Any]:
    """返回数据集内商品级行为漏斗，保留 PV 到购买的真实事件关系。"""

    contract = await _contract(dataset_id)
    rows = await fetch_all(
        """
        SELECT item_id, category_id,
               COUNT(*) FILTER (WHERE behavior_type = 'pv') AS pv,
               COUNT(*) FILTER (WHERE behavior_type = 'fav') AS fav,
               COUNT(*) FILTER (WHERE behavior_type = 'cart') AS cart,
               COUNT(*) FILTER (WHERE behavior_type = 'buy') AS buy,
               COUNT(DISTINCT user_id) AS users
        FROM commerce.dataset_behavior_events
        WHERE dataset_id = %s
        GROUP BY item_id, category_id
        ORDER BY buy DESC, pv DESC, item_id
        LIMIT %s
        """,
        (dataset_id, limit),
    )
    items = []
    for row in rows:
        pv = int(row["pv"] or 0)
        buy = int(row["buy"] or 0)
        items.append(
            {
                **row,
                "pv": pv,
                "fav": int(row["fav"] or 0),
                "cart": int(row["cart"] or 0),
                "buy": buy,
                "users": int(row["users"] or 0),
                "buy_conversion": round(buy / pv, 6) if pv else 0.0,
            }
        )
    return _response(
        dataset_id,
        contract,
        metric_definition={
            "pv": "商品页面浏览事件数",
            "buy": "商品购买事件数",
            "buy_conversion": "购买事件 ÷ 页面浏览事件；没有浏览事件时为 0",
        },
        items=items,
    )


async def rfm_segments(
    dataset_id: str,
    limit: int = 20,
    page: int = 1,
    dimension: str | None = None,
    value: str | None = None,
    segment_filter: str | None = None,
) -> dict[str, Any]:
    if segment_filter and segment_filter not in RFM_SEGMENTS:
        raise ValueError("segment 必须是流失风险、高价值、新近购买或稳定复购")
    contract = await _contract(dataset_id)
    window_end = date.fromisoformat(str(contract["window_end"]))
    scope_clause, scope_params, scope = _order_scope(dimension, value)
    rows = await fetch_all(
        """
        SELECT o.user_id,
               MAX(o.ordered_at)::date AS last_order_date,
               COUNT(DISTINCT o.order_id) AS frequency,
               SUM(o.quantity) AS units,
               SUM(o.quantity * o.selling_price - o.refund_amount) AS monetary,
               p.age_band, p.city_tier, p.member_level
        FROM commerce.dataset_orders o
        JOIN commerce.dataset_item_economics i
          ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
        LEFT JOIN commerce.dataset_user_profiles p
          ON p.dataset_id = o.dataset_id AND p.user_id = o.user_id
        WHERE o.dataset_id = %s
        """
        + scope_clause
        + """
        GROUP BY o.user_id, p.age_band, p.city_tier, p.member_level
        ORDER BY monetary DESC, frequency DESC, o.user_id
        """,
        (dataset_id, *scope_params),
    )
    monetary_values = sorted(_number(row["monetary"]) for row in rows)
    p75 = monetary_values[int((len(monetary_values) - 1) * 0.75)] if monetary_values else 0
    all_customers: list[dict[str, Any]] = []
    segment_counts: dict[str, int] = {}
    for row in rows:
        recency = (window_end - row["last_order_date"]).days
        monetary = _number(row["monetary"])
        segment = classify_rfm(recency, int(row["frequency"]), monetary, p75)
        segment_counts[segment] = segment_counts.get(segment, 0) + 1
        all_customers.append(
            {
                "user_id": row["user_id"],
                "last_order_date": row["last_order_date"].isoformat(),
                "recency_days": recency,
                "frequency": int(row["frequency"]),
                "units": int(row["units"] or 0),
                "monetary": round(monetary, 2),
                "segment": segment,
                "age_band": row["age_band"],
                "city_tier": row["city_tier"],
                "member_level": row["member_level"],
            }
        )
    filtered_customers = [
        customer
        for customer in all_customers
        if not segment_filter or customer["segment"] == segment_filter
    ]
    page_count = max((len(filtered_customers) + limit - 1) // limit, 1)
    page = min(max(page, 1), page_count)
    start = (page - 1) * limit
    customers = filtered_customers[start : start + limit]
    return _response(
        dataset_id,
        contract,
        scope=scope,
        metric_definition={
            "recency_days": "距最近一次购买的天数",
            "frequency": "窗口内订单数",
            "monetary": "订单净金额（合成成交价减合成退款）",
        },
        monetary_p75=round(p75, 2),
        customer_count=len(rows),
        filtered_customer_count=len(filtered_customers),
        segment=segment_filter,
        page=page,
        page_size=limit,
        page_count=page_count,
        segment_counts=segment_counts,
        customers=customers,
    )


def _cohort_week(value: date) -> date:
    return value - timedelta(days=value.weekday())


async def retention_metrics(
    dataset_id: str,
    dimension: str | None = None,
    value: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    """按用户首次购买周计算后续购买留存，不把浏览事件误当成留存。"""

    scope_clause, scope_params, scope = _order_scope(dimension, value)
    contract = await _contract(dataset_id)
    period_clause, period_params = _date_filter(window, "o.ordered_at", timestamp=True, as_of=True)
    rows = await fetch_all(
        """
        SELECT o.user_id, (o.ordered_at AT TIME ZONE 'UTC')::date AS activity_date
        FROM commerce.dataset_orders o
        JOIN commerce.dataset_item_economics i
          ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
        WHERE o.dataset_id = %s
        """
        + period_clause
        + scope_clause
        + """
        ORDER BY o.user_id, activity_date
        """,
        (dataset_id, *period_params, *scope_params),
    )
    activity_by_user: dict[Any, set[date]] = {}
    for row in rows:
        activity_date = row.get("activity_date")
        if isinstance(activity_date, datetime):
            activity_date = activity_date.date()
        if not isinstance(activity_date, date):
            continue
        activity_by_user.setdefault(row["user_id"], set()).add(activity_date)

    window_start = date.fromisoformat(str(contract["window_start"]))
    window_end = date.fromisoformat(str(contract["window_end"]))
    if window:
        window_start, window_end = window.start, window.end
    max_period = min(((window_end - window_start).days // 7) + 1, 12)
    cohorts: dict[date, set[Any]] = {}
    period_users: dict[date, dict[int, set[Any]]] = {}
    for user_id, activity_dates in activity_by_user.items():
        first_order = min(activity_dates)
        if window and first_order < window.start:
            continue
        cohort = _cohort_week(first_order)
        cohorts.setdefault(cohort, set()).add(user_id)
        for activity_date in activity_dates:
            activity_week = _cohort_week(activity_date)
            period = (activity_week - cohort).days // 7
            if 0 <= period < max_period:
                period_users.setdefault(cohort, {}).setdefault(period, set()).add(user_id)

    cohort_rows: list[dict[str, Any]] = []
    eligible_cohorts = 0
    eligible_users = 0
    retained_users = 0
    for cohort in sorted(cohorts):
        cohort_size = len(cohorts[cohort])
        has_full_week = cohort + timedelta(days=7) <= window_end
        period_rows = []
        for period in range(max_period):
            users = len(period_users.get(cohort, {}).get(period, set()))
            period_rows.append({
                "period": period,
                "label": "首周" if period == 0 else f"第 {period + 1} 周",
                "users": users,
                "rate": round(users / cohort_size, 6) if cohort_size else 0.0,
            })
        if has_full_week:
            eligible_cohorts += 1
            eligible_users += cohort_size
            retained_users += len(period_users.get(cohort, {}).get(1, set()))
        cohort_rows.append({
            "cohort_week": cohort.isoformat(),
            "cohort_users": cohort_size,
            "periods": period_rows,
        })

    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metric_definition={
            "cohort": "按用户首次购买所在周分组，只纳入分析期内首次购买的用户",
            "retention": "后续周仍发生购买的用户数 ÷ 首购周用户数",
            "eligible_7d": "首购周距窗口结束至少 7 天的用户，才纳入 7 日留存率",
        },
        summary={
            "buyer_count": sum(len(members) for members in cohorts.values()),
            "cohort_count": len(cohort_rows),
            "eligible_7d_cohorts": eligible_cohorts,
            "eligible_7d_users": eligible_users,
            "retained_7d_users": retained_users,
            "retention_7d_rate": round(retained_users / eligible_users, 6)
            if eligible_users else None,
        },
        cohorts=cohort_rows,
        max_period=max_period,
    )


async def channel_campaign_metrics(
    dataset_id: str,
    dimension: str | None = None,
    value: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    contract = await _contract(dataset_id)
    order_date_clause, order_date_params = _date_filter(window, "o.ordered_at", timestamp=True)
    session_date_clause, session_date_params = _date_filter(window, "s.started_at", timestamp=True)
    scope_clause, scope_params, scope = _order_scope(dimension, value)
    item_scoped = dimension in ITEM_SCOPE_DIMENSIONS
    session_select = (
        "NULL::bigint AS sessions,"
        if item_scoped
        else "COUNT(DISTINCT s.session_id) AS sessions,"
    )
    rows = await fetch_all(
        """
        SELECT s.channel_id, ch.name AS channel_name, ch.channel_type,
               s.campaign_id, ca.name AS campaign_name, ca.campaign_type,
               """
        + session_select
        + """
               COUNT(DISTINCT s.user_id) AS users,
               COUNT(DISTINCT o.order_id) AS orders,
               COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales
        FROM commerce.dataset_sessions s
        LEFT JOIN commerce.dataset_channels ch
          ON ch.dataset_id = s.dataset_id AND ch.channel_id = s.channel_id
        LEFT JOIN commerce.dataset_campaigns ca
          ON ca.dataset_id = s.dataset_id AND ca.campaign_id = s.campaign_id
        LEFT JOIN commerce.dataset_orders o
          ON o.dataset_id = s.dataset_id AND o.session_id = s.session_id
        """
        + order_date_clause
        + """
        LEFT JOIN commerce.dataset_item_economics i
          ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
        WHERE s.dataset_id = %s
        """
        + session_date_clause
        + scope_clause
        + """
        GROUP BY s.channel_id, ch.name, ch.channel_type, s.campaign_id,
                 ca.name, ca.campaign_type
        ORDER BY net_sales DESC, sessions DESC
        """,
        (*order_date_params, dataset_id, *session_date_params, *scope_params),
    )
    metrics = []
    for row in rows:
        sessions = int(row["sessions"]) if row["sessions"] is not None else None
        orders = int(row["orders"] or 0)
        metrics.append(
            {
                **row,
                "sessions": sessions,
                "users": int(row["users"] or 0),
                "orders": orders,
                "net_sales": round(_number(row["net_sales"]), 2),
                "order_conversion": round(orders / sessions, 6) if sessions else None,
            }
        )
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metric_definition={
            "order_conversion": (
                "商品或类目筛选时无商品级渠道曝光映射，不提供会话转化率"
                if item_scoped
                else "订单数 ÷ 会话数，不是广告平台归因转化率"
            ),
            "net_sales": "合成成交价减合成退款",
            "scoped_sessions": (
                "商品或类目筛选时不提供会话数；当前仅按筛选范围内的订单关联渠道汇总"
                if item_scoped
                else "按当前筛选范围统计会话"
            ),
        },
        metrics=metrics,
    )


async def profit_metrics(
    dataset_id: str,
    dimension: str | None = None,
    value: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    contract = await _contract(dataset_id)
    period_clause, period_params = _date_filter(window, "o.ordered_at", timestamp=True)
    scope_clause, scope_params, scope = _order_scope(dimension, value)
    rows = await fetch_all(
        """
        SELECT o.channel_id, ch.name AS channel_name,
               COUNT(DISTINCT o.order_id) AS orders,
               COALESCE(SUM(o.quantity * o.selling_price), 0) AS gross_sales,
               COALESCE(SUM(o.refund_amount), 0) AS refunds,
               COALESCE(SUM(o.quantity * i.cost_price), 0) AS cost,
               COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount
                            - o.quantity * i.cost_price), 0) AS gross_profit
        FROM commerce.dataset_orders o
        JOIN commerce.dataset_item_economics i
          ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
        LEFT JOIN commerce.dataset_channels ch
          ON ch.dataset_id = o.dataset_id AND ch.channel_id = o.channel_id
        WHERE o.dataset_id = %s
        """
        + period_clause
        + scope_clause
        + """
        GROUP BY o.channel_id, ch.name
        ORDER BY gross_profit DESC
        """,
        (dataset_id, *period_params, *scope_params),
    )
    metrics = []
    total = {"orders": 0, "gross_sales": 0.0, "refunds": 0.0, "cost": 0.0, "gross_profit": 0.0}
    for row in rows:
        values = {
            "orders": int(row["orders"] or 0),
            "gross_sales": _number(row["gross_sales"]),
            "refunds": _number(row["refunds"]),
            "cost": _number(row["cost"]),
            "gross_profit": _number(row["gross_profit"]),
        }
        total = {key: total[key] + value for key, value in values.items()}
        metrics.append(
            {
                **row,
                **{
                    key: round(value, 2) if key != "orders" else value
                    for key, value in values.items()
                },
                "gross_margin": round(values["gross_profit"] / values["gross_sales"], 6)
                if values["gross_sales"]
                else 0.0,
            }
        )
    total["gross_margin"] = (
        total["gross_profit"] / total["gross_sales"] if total["gross_sales"] else 0.0
    )
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metric_definition={
            "gross_profit": "净销售额 - 合成商品成本",
            "gross_margin": "毛利 ÷ 毛销售额",
        },
        total={
            key: round(value, 6) if key == "gross_margin" else round(value, 2)
            for key, value in total.items()
        },
        by_channel=metrics,
    )


async def inventory_analytics(
    dataset_id: str,
    limit: int = 20,
    page: int = 1,
    dimension: str | None = None,
    value: str | None = None,
    health: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    if health is not None and health not in INVENTORY_HEALTH_LABELS:
        raise ValueError(f"库存判断必须是：{'、'.join(INVENTORY_HEALTH_LABELS)}")
    contract = await _contract(dataset_id)
    period_clause, period_params = _date_filter(window, "s.snapshot_date")
    scope_clause, scope_params, scope = _order_scope(
        dimension,
        value,
        supported=ITEM_SCOPE_DIMENSIONS,
        item_alias="i",
    )
    rows = await fetch_all(
        """
        WITH latest AS (
          SELECT DISTINCT ON (s.item_id) s.item_id, i.category_id, s.snapshot_date,
                 s.closing_stock, s.reserved_qty
          FROM commerce.dataset_inventory_snapshots s
          JOIN commerce.dataset_item_economics i
            ON i.dataset_id = s.dataset_id AND i.item_id = s.item_id
          WHERE s.dataset_id = %s
          """
        + period_clause
        + scope_clause
        + """
          ORDER BY s.item_id, s.snapshot_date DESC
        ), velocity AS (
          SELECT s.item_id, AVG(s.sold_qty) AS average_daily_sold,
                 SUM(s.sold_qty) AS sold_units
          FROM commerce.dataset_inventory_snapshots s
          JOIN commerce.dataset_item_economics i
            ON i.dataset_id = s.dataset_id AND i.item_id = s.item_id
          WHERE s.dataset_id = %s
          """
        + period_clause
        + scope_clause
        + """
          GROUP BY s.item_id
        )
        SELECT l.item_id, l.snapshot_date, l.closing_stock, l.reserved_qty,
               v.average_daily_sold, v.sold_units
        FROM latest l
        JOIN velocity v ON v.item_id = l.item_id
        ORDER BY l.closing_stock DESC, l.item_id
        """,
        (dataset_id, *period_params, *scope_params, dataset_id, *period_params, *scope_params),
    )
    all_items: list[dict[str, Any]] = []
    risk_counts: dict[str, int] = {label: 0 for label in INVENTORY_HEALTH_LABELS}
    for row in rows:
        closing_stock = int(row["closing_stock"] or 0)
        average_daily_sold = _number(row["average_daily_sold"])
        days_cover = closing_stock / average_daily_sold if average_daily_sold > 0 else None
        label = inventory_health_label(closing_stock, average_daily_sold, days_cover)
        risk_counts[label] = risk_counts.get(label, 0) + 1
        all_items.append(
            {
                "item_id": row["item_id"],
                "snapshot_date": row["snapshot_date"].isoformat(),
                "closing_stock": closing_stock,
                "reserved_qty": int(row["reserved_qty"] or 0),
                "sold_units": int(row["sold_units"] or 0),
                "average_daily_sold": round(average_daily_sold, 4),
                "days_cover": round(days_cover, 2) if days_cover is not None else None,
                "health_label": label,
            }
        )
    filtered_items = [
        item for item in all_items if health is None or item["health_label"] == health
    ]
    page_count = max((len(filtered_items) + limit - 1) // limit, 1)
    page = min(max(page, 1), page_count)
    start = (page - 1) * limit
    items = filtered_items[start : start + limit]
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metric_definition={
            "days_cover": "期末库存除以平均日销量。期间销量为零时无法计算可售天数。",
            "health_label": "库存正常、库存积压、缺货风险或有库存但无销量",
        },
        item_count=len(rows),
        filtered_item_count=len(filtered_items),
        selected_health=health,
        page=page,
        page_size=limit,
        page_count=page_count,
        risk_counts=risk_counts,
        items=items,
    )


async def replenishment_forecast(
    dataset_id: str,
    limit: int = 20,
    page: int = 1,
    dimension: str | None = None,
    value: str | None = None,
    lead_time_days: int = 7,
    target_days: int = 30,
    priority: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    """按库存、日均销量和显式假设给出补货参考，不生成采购指令。"""

    if not 1 <= lead_time_days <= 90:
        raise ValueError("供货周期必须在 1 到 90 天之间")
    if not 1 <= target_days <= 180:
        raise ValueError("目标覆盖天数必须在 1 到 180 天之间")
    if priority is not None and priority not in REPLENISHMENT_PRIORITIES:
        raise ValueError(f"补货判断必须是：{'、'.join(REPLENISHMENT_PRIORITIES)}")
    priority_filter = priority
    inventory = await inventory_analytics(
        dataset_id,
        limit=100_000,
        page=1,
        dimension=dimension,
        value=value,
        window=window,
    )
    if inventory.get("status") == "no_data":
        return inventory
    all_items = inventory.get("items", [])
    priority_rank = {
        "优先评估补货": 0,
        "建议评估补货": 1,
        "暂不建议补货": 2,
        "无销量先观察": 3,
    }
    forecast_items: list[dict[str, Any]] = []
    priority_counts = {label: 0 for label in priority_rank}
    total_reference_units = 0
    coverage_days = lead_time_days + target_days
    for row in all_items:
        average_daily_sold = _number(row.get("average_daily_sold"))
        closing_stock = int(row.get("closing_stock") or 0)
        reserved_qty = int(row.get("reserved_qty") or 0)
        available_stock = max(closing_stock - reserved_qty, 0)
        available_days_cover = (
            available_stock / average_daily_sold if average_daily_sold > 0 else None
        )
        if average_daily_sold <= 0:
            priority = "无销量先观察"
            reference_units = 0
            reason = "窗口内没有销量，先检查商品页、价格和曝光，不能据此补货。"
        else:
            forecast_units = average_daily_sold * coverage_days
            reference_units = max(0, ceil(forecast_units - available_stock))
            if available_stock <= 0 or available_days_cover < lead_time_days:
                priority = "优先评估补货"
                reason = "按当前销量，可用库存可能无法覆盖供货周期。"
            elif available_days_cover < coverage_days:
                priority = "建议评估补货"
                reason = "库存可以覆盖供货周期，但还未达到目标覆盖天数。"
            else:
                priority = "暂不建议补货"
                reason = "当前可用库存预计可以覆盖供货周期和目标缓冲。"
        priority_counts[priority] += 1
        total_reference_units += reference_units
        forecast_items.append(
            {
                **row,
                "available_stock": available_stock,
                "available_days_cover": (
                    round(available_days_cover, 2) if available_days_cover is not None else None
                ),
                "forecast_units_for_target": round(
                    average_daily_sold * coverage_days, 2
                ),
                "reference_replenishment_units": reference_units,
                "replenishment_priority": priority,
                "reason": reason,
                "_priority_rank": priority_rank[priority],
            }
        )
    forecast_items.sort(
        key=lambda row: (
            row["_priority_rank"],
            -int(row["reference_replenishment_units"]),
            int(row["item_id"]),
        )
    )
    filtered_items = [
        item for item in forecast_items
        if priority_filter is None or item["replenishment_priority"] == priority_filter
    ]
    page_count = max((len(filtered_items) + limit - 1) // limit, 1)
    page = min(max(page, 1), page_count)
    start = (page - 1) * limit
    items = [
        {key: value for key, value in row.items() if key != "_priority_rank"}
        for row in filtered_items[start : start + limit]
    ]
    return {
        **inventory,
        "metric_definition": {
            "available_stock": "结存库存 - 预留库存，最低按 0 计算",
            "forecast_units_for_target": "日均销量 ×（供货周期 + 目标覆盖天数）",
            "reference_replenishment_units": "目标周期预计需求 - 可用库存，最低按 0 计算",
            "replenishment_priority": "结合库存覆盖天数和显式假设给出的补货参考，不是采购指令",
        },
        "assumptions": {
            "lead_time_days": lead_time_days,
            "target_days": target_days,
            "coverage_days": coverage_days,
            "formula": "max(0, 日均销量 ×（供货周期 + 目标覆盖天数）- 可用库存)",
        },
        "summary": {
            "item_count": len(forecast_items),
            "filtered_item_count": len(filtered_items),
            "priority_counts": priority_counts,
            "reference_replenishment_item_count": sum(
                1 for row in forecast_items
                if row["reference_replenishment_units"] > 0
            ),
            "total_reference_replenishment_units": total_reference_units,
        },
        "page": page,
        "page_size": limit,
        "page_count": page_count,
        "selected_priority": priority_filter,
        "items": items,
    }


async def lifecycle_metrics(
    dataset_id: str,
    limit: int = 20,
    page: int = 1,
    stage: str | None = None,
    dimension: str | None = None,
    value: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    """按订单首次/最近活跃时间给出商品经营阶段，不冒充真实上下架生命周期。"""

    contract = await _contract(dataset_id)
    order_date_clause, order_date_params = _date_filter(window, "o.ordered_at", timestamp=True)
    window_start = date.fromisoformat(str(contract["window_start"]))
    window_end = date.fromisoformat(str(contract["window_end"]))
    scope_clause, scope_params, scope = _order_scope(
        dimension,
        value,
        supported=ITEM_SCOPE_DIMENSIONS,
        item_alias="i",
    )
    if window:
        window_start, window_end = window.start, window.end
    if stage is not None and stage not in LIFECYCLE_STAGES:
        raise ValueError(f"商品阶段必须是：{'、'.join(LIFECYCLE_STAGES)}")
    rows = await fetch_all(
        """
        SELECT i.item_id, i.category_id,
               MIN(o.ordered_at AT TIME ZONE 'UTC')::date AS first_order_date,
               MAX(o.ordered_at AT TIME ZONE 'UTC')::date AS last_order_date,
               COUNT(DISTINCT o.order_id) AS orders,
               SUM(o.quantity) AS units,
               SUM(o.quantity * o.selling_price - o.refund_amount) AS net_sales
        FROM commerce.dataset_item_economics i
        LEFT JOIN commerce.dataset_orders o
          ON o.dataset_id = i.dataset_id AND o.item_id = i.item_id
        """
        + order_date_clause
        + """
        WHERE i.dataset_id = %s
        """
        + scope_clause
        + """
        GROUP BY i.item_id, i.category_id
        ORDER BY net_sales DESC NULLS LAST, i.item_id
        """,
        (*order_date_params, dataset_id, *scope_params),
    )
    stage_counts: dict[str, int] = {label: 0 for label in LIFECYCLE_STAGES}
    classified_items: list[dict[str, Any]] = []
    for row in rows:
        row_stage, active_days, days_since_last = classify_lifecycle_stage(
            window_start,
            window_end,
            row["first_order_date"],
            row["last_order_date"],
        )
        stage_counts[row_stage] += 1
        classified_items.append(
            {
                "item_id": row["item_id"],
                "category_id": row["category_id"],
                "stage": row_stage,
                "first_order_date": _iso(row["first_order_date"]),
                "last_order_date": _iso(row["last_order_date"]),
                "active_days": active_days,
                "days_since_last_order": days_since_last,
                "orders": int(row["orders"] or 0),
                "units": int(row["units"] or 0),
                "net_sales": round(_number(row["net_sales"]), 2),
            }
        )
    filtered_items = [
        item for item in classified_items if stage is None or item["stage"] == stage
    ]
    page_count = max((len(filtered_items) + limit - 1) // limit, 1)
    page = min(page, page_count)
    start = (page - 1) * limit
    items = filtered_items[start : start + limit]
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        metric_definition={
            "stage": "根据窗口内首次购买、最近购买和活跃天数推断的经营阶段",
            "boundary": "没有真实上架、下架和生命周期事件，因此不是商品真实生命周期",
        },
        stage_counts=stage_counts,
        item_count=len(rows),
        filtered_item_count=len(filtered_items),
        selected_stage=stage,
        page=page,
        page_size=limit,
        page_count=page_count,
        items=items,
    )


async def price_band_comparison(
    dataset_id: str,
    limit: int = 20,
    page: int = 1,
    dimension: str | None = None,
    value: str | None = None,
    price_band: str | None = None,
    stratify_by: str | None = None,
    balance_by: str | None = None,
    adjust_by: str | None = None,
    *,
    window: AnalysisWindow | None = None,
) -> dict[str, Any]:
    """提供价格带对比，并在有多价格观察时计算可解释的需求弹性。"""

    if price_band is not None and price_band not in PRICE_BANDS:
        raise ValueError(f"价格带必须是：{'、'.join(PRICE_BANDS)}")
    if stratify_by is not None and stratify_by not in USER_PROFILE_STRATIFICATION_FIELDS:
        raise ValueError("分层字段必须是 member_level、city_tier 或 age_band")
    if balance_by is not None and balance_by not in USER_PROFILE_STRATIFICATION_FIELDS:
        raise ValueError("平衡检查字段必须是 member_level、city_tier 或 age_band")
    if adjust_by is not None and adjust_by not in USER_PROFILE_STRATIFICATION_FIELDS:
        raise ValueError("标准化字段必须是 member_level、city_tier 或 age_band")
    price_band_clause = ""
    price_band_params: tuple[int, ...] = ()
    if price_band == "0-50":
        price_band_clause = " AND i.list_price < %s"
        price_band_params = (50,)
    elif price_band == "50-200":
        price_band_clause = " AND i.list_price >= %s AND i.list_price < %s"
        price_band_params = (50, 200)
    elif price_band == "200-500":
        price_band_clause = " AND i.list_price >= %s AND i.list_price < %s"
        price_band_params = (200, 500)
    elif price_band == "500-1000":
        price_band_clause = " AND i.list_price >= %s AND i.list_price < %s"
        price_band_params = (500, 1000)
    elif price_band == "1000+":
        price_band_clause = " AND i.list_price >= %s"
        price_band_params = (1000,)

    contract = await _contract(dataset_id)
    order_date_clause, order_date_params = _date_filter(window, "o.ordered_at", timestamp=True)
    observation_clause, observation_params = _date_filter(window, "e.observation_date")
    assignment_clause, assignment_params = _date_filter(
        window, "assigned_at", timestamp=True, as_of=True
    )
    outcome_clause, outcome_params = _date_filter(window, "outcome_date")
    scope_clause, scope_params, scope = _order_scope(
        dimension,
        value,
        supported=ITEM_SCOPE_DIMENSIONS,
        item_alias="i",
    )
    rows = await fetch_all(
        """
        WITH item_sales AS (
          SELECT i.item_id, i.list_price, i.discount_rate,
                 COUNT(DISTINCT o.order_id) AS orders,
                 COALESCE(SUM(o.quantity), 0) AS units,
                 COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales
          FROM commerce.dataset_item_economics i
          LEFT JOIN commerce.dataset_orders o
            ON o.dataset_id = i.dataset_id AND o.item_id = i.item_id
        """
        + order_date_clause
        + """
          WHERE i.dataset_id = %s
          """
        + scope_clause
        + price_band_clause
        + """
          GROUP BY i.item_id, i.list_price, i.discount_rate
        )
        SELECT CASE
                 WHEN list_price < 50 THEN '0-50'
                 WHEN list_price < 200 THEN '50-200'
                 WHEN list_price < 500 THEN '200-500'
                 WHEN list_price < 1000 THEN '500-1000'
                 ELSE '1000+'
               END AS price_band,
               COUNT(*) AS item_count,
               SUM(orders) AS orders,
               SUM(units) AS units,
               SUM(net_sales) AS net_sales,
               AVG(discount_rate) AS average_discount_rate
        FROM item_sales
        GROUP BY 1
        ORDER BY MIN(list_price)
        """,
        (*order_date_params, dataset_id, *scope_params, *price_band_params),
    )
    bands = [
        {
            **row,
            "item_count": int(row["item_count"] or 0),
            "orders": int(row["orders"] or 0),
            "units": int(row["units"] or 0),
            "net_sales": round(_number(row["net_sales"]), 2),
            "average_discount_rate": round(_number(row["average_discount_rate"]), 4),
        }
        for row in rows
    ]
    elasticity_rows = await fetch_all(
        """
        WITH price_points AS (
          SELECT o.item_id, o.selling_price,
                 SUM(quantity)::double precision AS units,
                 COUNT(DISTINCT order_id) AS orders
          FROM commerce.dataset_orders o
          JOIN commerce.dataset_item_economics i
            ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
          WHERE o.dataset_id = %s
            AND o.selling_price > 0
            AND o.quantity > 0
            AND o.payment_status = 'paid'
          """
        + order_date_clause
        + scope_clause
        + price_band_clause
        + """
          GROUP BY o.item_id, o.selling_price
        ), eligible AS (
          SELECT item_id,
                 COUNT(*) AS price_points,
                 MIN(selling_price) AS min_price,
                 MAX(selling_price) AS max_price,
                 SUM(units) AS units,
                 SUM(orders) AS orders,
                 REGR_SLOPE(
                   LN(NULLIF(units, 0)),
                   LN(NULLIF(selling_price, 0))
                 ) AS elasticity
          FROM price_points
          GROUP BY item_id
          HAVING COUNT(*) >= 2
        )
        SELECT e.item_id, i.category_id, e.price_points, e.min_price,
               e.max_price, e.units, e.orders, e.elasticity
        FROM eligible e
        JOIN commerce.dataset_item_economics i
          ON i.dataset_id = %s AND i.item_id = e.item_id
        WHERE e.elasticity IS NOT NULL
        ORDER BY e.elasticity ASC, e.item_id
        """,
        (dataset_id, *order_date_params, *scope_params, *price_band_params, dataset_id),
    )
    all_item_elasticities = [
        {
            "item_id": row["item_id"],
            "category_id": row["category_id"],
            "price_points": int(row["price_points"] or 0),
            "min_price": round(_number(row["min_price"]), 2),
            "max_price": round(_number(row["max_price"]), 2),
            "units": int(row["units"] or 0),
            "orders": int(row["orders"] or 0),
            "elasticity": round(_number(row["elasticity"]), 4),
        }
        for row in elasticity_rows
    ]
    average_elasticity = (
        sum(row["elasticity"] for row in all_item_elasticities) / len(all_item_elasticities)
        if all_item_elasticities else None
    )
    if all_item_elasticities:
        status = "estimated"
        explanation = (
            "基于同一商品至少两个实际成交价格点与对应购买量，用对数回归估算需求弹性；"
            "这是演示数据分析，不是因果实验结论。"
        )
        required_for_estimation: list[str] = []
    else:
        status = "insufficient_data_for_elasticity"
        explanation = (
            "当前数据缺少同一商品至少两个有效成交价格点，无法计算价格弹性；"
            "仅展示价格带对比。"
        )
        required_for_estimation = [
            "同一商品多个价格时点",
            "对应销量或转化变化",
            "活动/流量等干扰因素",
        ]

    # 只有契约明确声明实验观察时才查询新表。这样旧数据集和普通 CSV
    # 数据集可以安全复用接口，并明确落到“没有实验数据”的状态。
    row_counts = contract.get("row_counts") or {}
    synthetic_fields = contract.get("synthetic_fields") or []
    experiment_declared = (
        "price_experiment_observations" in row_counts
        or "price_experiment_observations" in synthetic_fields
    )
    experiment_results: list[dict[str, Any]] = []
    assignment_evidence_by_experiment: dict[str, dict[str, Any]] = {}
    assignment_balance_by_experiment: dict[str, dict[str, Any]] = {}
    stratified_statistics_by_experiment: dict[str, dict[str, Any]] = {}
    standardized_statistics_by_experiment: dict[str, dict[str, Any]] = {}
    stratification_status = "not_requested" if stratify_by is None else "not_available"
    assignment_balance_status = "not_requested" if balance_by is None else "not_provided"
    standardization_status = "not_requested" if adjust_by is None else "not_provided"
    if experiment_declared:
        experiment_rows = await fetch_all(
            """
            SELECT e.experiment_id, e.observation_date, e.item_id, i.category_id,
                   e.variant, e.selling_price, e.exposed_users, e.purchasers,
                   e.units, e.assignment_unit, e.allocation_method, e.synthetic
            FROM commerce.dataset_price_experiment_observations e
            JOIN commerce.dataset_item_economics i
              ON i.dataset_id = e.dataset_id AND i.item_id = e.item_id
            WHERE e.dataset_id = %s
              AND e.exposed_users > 0
              AND e.selling_price > 0
            """
            + observation_clause
            + scope_clause
            + price_band_clause
            + """
            ORDER BY e.experiment_id, e.item_id, e.observation_date, e.variant
            """,
            (dataset_id, *observation_params, *scope_params, *price_band_params),
        )
        grouped: dict[str, dict[str, Any]] = {}
        for row in experiment_rows:
            experiment_id = str(row["experiment_id"])
            experiment = grouped.setdefault(
                experiment_id,
                {
                    "experiment_id": experiment_id,
                    "items": set(),
                    "dates": set(),
                    "variants": {},
                    "synthetic": bool(row.get("synthetic", True)),
                    "allocation_method": row.get("allocation_method"),
                    "assignment_unit": row.get("assignment_unit"),
                },
            )
            variant = str(row["variant"])
            aggregate = experiment["variants"].setdefault(
                variant,
                {"exposed_users": 0, "purchasers": 0, "units": 0, "prices": []},
            )
            experiment["items"].add(int(row["item_id"]))
            experiment["dates"].add(str(row["observation_date"]))
            aggregate["exposed_users"] += int(row["exposed_users"] or 0)
            aggregate["purchasers"] += int(row["purchasers"] or 0)
            aggregate["units"] += int(row["units"] or 0)
            aggregate["prices"].append(_number(row["selling_price"]))

        for experiment in grouped.values():
            control = experiment["variants"].get("control")
            treatment = experiment["variants"].get("treatment")
            if not control or not treatment:
                continue
            control_rate = (
                control["purchasers"] / control["exposed_users"]
                if control["exposed_users"]
                else 0.0
            )
            treatment_rate = (
                treatment["purchasers"] / treatment["exposed_users"]
                if treatment["exposed_users"]
                else 0.0
            )
            relative_lift = (treatment_rate - control_rate) / control_rate if control_rate else None
            statistical_evidence = _two_proportion_evidence(
                control["purchasers"],
                control["exposed_users"],
                treatment["purchasers"],
                treatment["exposed_users"],
            )
            experiment_results.append(
                {
                    "experiment_id": experiment["experiment_id"],
                    "item_count": len(experiment["items"]),
                    "observation_days": len(experiment["dates"]),
                    "control_price": round(sum(control["prices"]) / len(control["prices"]), 2),
                    "treatment_price": round(
                        sum(treatment["prices"]) / len(treatment["prices"]), 2
                    ),
                    "control_exposed_users": control["exposed_users"],
                    "treatment_exposed_users": treatment["exposed_users"],
                    "control_purchasers": control["purchasers"],
                    "treatment_purchasers": treatment["purchasers"],
                    "control_conversion_rate": round(control_rate, 6),
                    "treatment_conversion_rate": round(treatment_rate, 6),
                    **statistical_evidence,
                    "relative_conversion_lift": (
                        round(relative_lift, 6) if relative_lift is not None else None
                    ),
                    "allocation_method": experiment["allocation_method"],
                    "assignment_unit": experiment["assignment_unit"],
                    "synthetic": experiment["synthetic"],
                }
            )
        if "price_experiment_assignments" in row_counts:
            assignment_rows = await fetch_all(
                f"""
                SELECT experiment_id,
                       COUNT(*) AS assignment_rows,
                       COUNT(DISTINCT user_id) AS assigned_users,
                       COUNT(*) FILTER (WHERE variant = 'control') AS control_assigned_users,
                       COUNT(*) FILTER (WHERE variant = 'treatment') AS treatment_assigned_users,
                       MIN(assigned_at) AS assigned_from,
                       MAX(assigned_at) AS assigned_to,
                       STRING_AGG(DISTINCT allocation_method, ', ' ORDER BY allocation_method)
                         AS allocation_methods,
                       BOOL_AND(synthetic) AS all_synthetic,
                       BOOL_OR(NOT synthetic) AS has_observed
                FROM commerce.dataset_price_experiment_assignments
                WHERE dataset_id = %s {assignment_clause}
                GROUP BY experiment_id
                """,
                (dataset_id, *assignment_params),
            )
            for row in assignment_rows:
                experiment_id = str(row["experiment_id"])
                assignment_count = int(row["assignment_rows"] or 0)
                assigned_users = int(row["assigned_users"] or 0)
                control_users = int(row["control_assigned_users"] or 0)
                treatment_users = int(row["treatment_assigned_users"] or 0)
                duplicate_count = max(assignment_count - assigned_users, 0)
                allocation_methods = str(row.get("allocation_methods") or "")
                declared_randomized = any(
                    token in allocation_methods.lower()
                    for token in ("random", "hash", "随机")
                )
                complete = (
                    control_users > 0
                    and treatment_users > 0
                    and duplicate_count == 0
                )
                balance = (
                    min(control_users, treatment_users) / assigned_users
                    if assigned_users
                    else 0.0
                )
                assignment_evidence_by_experiment[experiment_id] = {
                    **({"assigned_as_of": window.end.isoformat()} if window else {}),
                    "status": (
                        "declared_randomized"
                        if complete and declared_randomized
                        else "not_verified"
                        if complete
                        else "incomplete"
                    ),
                    "assignment_rows": assignment_count,
                    "assigned_users": assigned_users,
                    "control_assigned_users": control_users,
                    "treatment_assigned_users": treatment_users,
                    "balance_ratio": round(balance, 6),
                    "duplicate_assignment_count": duplicate_count,
                    "assigned_from": _iso(row.get("assigned_from")),
                    "assigned_to": _iso(row.get("assigned_to")),
                    "allocation_methods": allocation_methods,
                    "synthetic": bool(row.get("all_synthetic", False)),
                    "has_observed_rows": bool(row.get("has_observed", False)),
                }
            if balance_by is not None:
                balance_rows = await fetch_all(
                    f"""
                    SELECT a.experiment_id,
                           COALESCE({USER_PROFILE_STRATIFICATION_FIELDS[balance_by]}::text,
                                    'unknown') AS stratum,
                           a.variant,
                           COUNT(DISTINCT a.user_id) AS assigned_users
                    FROM commerce.dataset_price_experiment_assignments a
                    LEFT JOIN commerce.dataset_user_profiles p
                      ON p.dataset_id = a.dataset_id AND p.user_id = a.user_id
                    WHERE a.dataset_id = %s {assignment_clause}
                    GROUP BY a.experiment_id, stratum, a.variant
                    ORDER BY a.experiment_id, stratum, a.variant
                    """,
                    (dataset_id, *assignment_params),
                )
                balance_groups: dict[str, dict[str, dict[str, int]]] = {}
                for row in balance_rows:
                    experiment_id = str(row["experiment_id"])
                    stratum = str(row["stratum"] or "unknown")
                    variant = str(row["variant"])
                    balance_groups.setdefault(experiment_id, {}).setdefault(
                        stratum, {}
                    )[variant] = int(row["assigned_users"] or 0)
                assignment_balance_status = "available" if balance_groups else "not_provided"
                for experiment_id, strata in balance_groups.items():
                    evidence = assignment_evidence_by_experiment.get(experiment_id, {})
                    control_total = int(evidence.get("control_assigned_users", 0))
                    treatment_total = int(evidence.get("treatment_assigned_users", 0))
                    stratum_rows: list[dict[str, Any]] = []
                    unknown_users = 0
                    for stratum, variants in strata.items():
                        control_users = int(variants.get("control", 0))
                        treatment_users = int(variants.get("treatment", 0))
                        if stratum == "unknown":
                            unknown_users = control_users + treatment_users
                        control_share = control_users / control_total if control_total else None
                        treatment_share = (
                            treatment_users / treatment_total if treatment_total else None
                        )
                        share_difference = (
                            abs(treatment_share - control_share)
                            if control_share is not None and treatment_share is not None
                            else None
                        )
                        stratum_rows.append(
                            {
                                "stratum": stratum,
                                "control_users": control_users,
                                "treatment_users": treatment_users,
                                "control_share": (
                                    round(control_share, 6)
                                    if control_share is not None
                                    else None
                                ),
                                "treatment_share": (
                                    round(treatment_share, 6)
                                    if treatment_share is not None
                                    else None
                                ),
                                "absolute_share_difference": (
                                    round(share_difference, 6)
                                    if share_difference is not None
                                    else None
                                ),
                            }
                        )
                    evidence_status = str(evidence.get("status", "incomplete"))
                    missing_variant_stratum = any(
                        not variants.get("control") or not variants.get("treatment")
                        for variants in strata.values()
                    )
                    if control_total == 0 or treatment_total == 0:
                        status = "insufficient_variant_coverage"
                    elif evidence_status == "incomplete":
                        status = "incomplete"
                    elif missing_variant_stratum:
                        status = "insufficient_variant_coverage"
                    elif unknown_users:
                        status = "partial_profile_coverage"
                    else:
                        status = "descriptive"
                    assignment_balance_by_experiment[experiment_id] = {
                        "status": status,
                        "dimension": balance_by,
                        "control_users": control_total,
                        "treatment_users": treatment_total,
                        "unknown_user_count": unknown_users,
                        "strata": stratum_rows,
                        "explanation": (
                            "这是按用户画像比较对照组和处理组构成的描述性检查；"
                            "未知画像已单独列出，不代表随机化或因果关系。"
                        ),
                    }
        elif balance_by is not None:
            assignment_balance_status = "not_provided"
        outcome_evidence_by_experiment: dict[str, dict[str, Any]] = {}
        outcome_statistics_by_experiment: dict[str, dict[str, Any]] = {}
        if "price_experiment_outcomes" in row_counts:
            outcome_rows = await fetch_all(
                f"""
                SELECT experiment_id,
                       COUNT(*) AS outcome_rows,
                       COUNT(DISTINCT user_id) AS outcome_users,
                       COUNT(*) FILTER (WHERE purchased = 1) AS outcome_purchasers,
                       COALESCE(SUM(units), 0) AS outcome_units,
                       MIN(outcome_date) AS outcome_from,
                       MAX(outcome_date) AS outcome_to,
                       BOOL_AND(synthetic) AS all_synthetic,
                       BOOL_OR(NOT synthetic) AS has_observed
                FROM commerce.dataset_price_experiment_outcomes
                WHERE dataset_id = %s {outcome_clause}
                GROUP BY experiment_id
                """,
                (dataset_id, *outcome_params),
            )
            for row in outcome_rows:
                experiment_id = str(row["experiment_id"])
                outcome_count = int(row["outcome_rows"] or 0)
                outcome_users = int(row["outcome_users"] or 0)
                assigned_users = int(
                    assignment_evidence_by_experiment.get(experiment_id, {}).get(
                        "assigned_users", 0
                    )
                )
                coverage = outcome_users / assigned_users if assigned_users else 0.0
                outcome_evidence_by_experiment[experiment_id] = {
                    "status": "complete" if assigned_users and coverage >= 1 else "incomplete",
                    "outcome_rows": outcome_count,
                    "outcome_users": outcome_users,
                    "assigned_users": assigned_users,
                    "coverage_ratio": round(coverage, 6),
                    "outcome_purchasers": int(row["outcome_purchasers"] or 0),
                    "outcome_units": int(row["outcome_units"] or 0),
                    "outcome_from": _iso(row.get("outcome_from")),
                    "outcome_to": _iso(row.get("outcome_to")),
                    "synthetic": bool(row.get("all_synthetic", False)),
                    "has_observed_rows": bool(row.get("has_observed", False)),
                }
            outcome_stat_rows = await fetch_all(
                f"""
                SELECT experiment_id, variant,
                       COUNT(*) AS outcome_users,
                       COUNT(*) FILTER (WHERE purchased = 1) AS outcome_purchasers,
                       COALESCE(SUM(units), 0) AS outcome_units
                FROM commerce.dataset_price_experiment_outcomes
                WHERE dataset_id = %s {outcome_clause}
                GROUP BY experiment_id, variant
                ORDER BY experiment_id, variant
                """,
                (dataset_id, *outcome_params),
            )
            outcome_stat_groups: dict[str, dict[str, dict[str, int]]] = {}
            for row in outcome_stat_rows:
                experiment_id = str(row["experiment_id"])
                variant = str(row["variant"])
                outcome_stat_groups.setdefault(experiment_id, {})[variant] = {
                    "users": int(row["outcome_users"] or 0),
                    "purchasers": int(row["outcome_purchasers"] or 0),
                    "units": int(row["outcome_units"] or 0),
                }
            for experiment_id, variants in outcome_stat_groups.items():
                evidence_status = outcome_evidence_by_experiment.get(
                    experiment_id, {}
                ).get("status", "incomplete")
                control = variants.get("control")
                treatment = variants.get("treatment")
                if evidence_status == "complete" and control and treatment:
                    control_users = control["users"]
                    treatment_users = treatment["users"]
                    control_purchasers = control["purchasers"]
                    treatment_purchasers = treatment["purchasers"]
                    control_rate = (
                        control_purchasers / control_users if control_users else 0.0
                    )
                    treatment_rate = (
                        treatment_purchasers / treatment_users if treatment_users else 0.0
                    )
                    outcome_statistics_by_experiment[experiment_id] = {
                        "status": "complete",
                        "control_users": control_users,
                        "treatment_users": treatment_users,
                        "control_purchasers": control_purchasers,
                        "treatment_purchasers": treatment_purchasers,
                        "control_units": control["units"],
                        "treatment_units": treatment["units"],
                        "control_conversion_rate": round(control_rate, 6),
                        "treatment_conversion_rate": round(treatment_rate, 6),
                        **_two_proportion_evidence(
                            control_purchasers,
                            control_users,
                            treatment_purchasers,
                            treatment_users,
                        ),
                        "adjusted_p_value": None,
                        "multiple_testing_significance_status": "not_evaluated",
                    }
                else:
                    outcome_statistics_by_experiment[experiment_id] = {
                        "status": evidence_status,
                        "control_users": None,
                        "treatment_users": None,
                        "control_purchasers": None,
                        "treatment_purchasers": None,
                        "control_units": None,
                        "treatment_units": None,
                        "control_conversion_rate": None,
                        "treatment_conversion_rate": None,
                        "absolute_conversion_lift": None,
                        "absolute_conversion_lift_ci_low": None,
                        "absolute_conversion_lift_ci_high": None,
                        "confidence_level": None,
                        "p_value": None,
                        "z_score": None,
                        "sample_status": "not_ready",
                        "significance_status": "not_ready",
                        "adjusted_p_value": None,
                        "multiple_testing_significance_status": "not_ready",
                    }
        if stratify_by is not None and "price_experiment_outcomes" in row_counts:
            stratified_rows = await fetch_all(
                f"""
                SELECT o.experiment_id,
                       COALESCE({USER_PROFILE_STRATIFICATION_FIELDS[stratify_by]}::text,
                                'unknown') AS stratum,
                       o.variant,
                       COUNT(*) AS outcome_users,
                       COUNT(*) FILTER (WHERE o.purchased = 1) AS outcome_purchasers,
                       COALESCE(SUM(o.units), 0) AS outcome_units
                FROM commerce.dataset_price_experiment_outcomes o
                LEFT JOIN commerce.dataset_user_profiles p
                  ON p.dataset_id = o.dataset_id AND p.user_id = o.user_id
                WHERE o.dataset_id = %s {outcome_clause}
                GROUP BY o.experiment_id, stratum, o.variant
                ORDER BY o.experiment_id, stratum, o.variant
                """,
                (dataset_id, *outcome_params),
            )
            stratification_status = "not_provided" if not stratified_rows else "available"
            stratified_groups: dict[str, dict[str, dict[str, dict[str, int]]]] = {}
            for row in stratified_rows:
                experiment_id = str(row["experiment_id"])
                stratum = str(row["stratum"] or "unknown")
                variant = str(row["variant"])
                stratified_groups.setdefault(experiment_id, {}).setdefault(
                    stratum, {}
                )[variant] = {
                    "users": int(row["outcome_users"] or 0),
                    "purchasers": int(row["outcome_purchasers"] or 0),
                    "units": int(row["outcome_units"] or 0),
                }
            for experiment_id, strata in stratified_groups.items():
                evidence_status = outcome_evidence_by_experiment.get(
                    experiment_id, {}
                ).get("status", "incomplete")
                stratum_rows: list[dict[str, Any]] = []
                for stratum, variants in strata.items():
                    control = variants.get("control")
                    treatment = variants.get("treatment")
                    if evidence_status != "complete":
                        stratum_rows.append(
                            {
                                "stratum": stratum,
                                "status": evidence_status,
                                "control_users": None,
                                "treatment_users": None,
                                "control_purchasers": None,
                                "treatment_purchasers": None,
                                "control_units": None,
                                "treatment_units": None,
                                "control_conversion_rate": None,
                                "treatment_conversion_rate": None,
                                "absolute_conversion_difference": None,
                            }
                        )
                        continue
                    if not control or not treatment:
                        stratum_rows.append(
                            {
                                "stratum": stratum,
                                "status": "insufficient_variant_coverage",
                                "control_users": control["users"] if control else None,
                                "treatment_users": treatment["users"] if treatment else None,
                                "control_purchasers": (
                                    control["purchasers"] if control else None
                                ),
                                "treatment_purchasers": (
                                    treatment["purchasers"] if treatment else None
                                ),
                                "control_units": control["units"] if control else None,
                                "treatment_units": treatment["units"] if treatment else None,
                                "control_conversion_rate": None,
                                "treatment_conversion_rate": None,
                                "absolute_conversion_difference": None,
                            }
                        )
                        continue
                    control_rate = control["purchasers"] / control["users"]
                    treatment_rate = treatment["purchasers"] / treatment["users"]
                    stratum_rows.append(
                        {
                            "stratum": stratum,
                            "status": "descriptive",
                            "control_users": control["users"],
                            "treatment_users": treatment["users"],
                            "control_purchasers": control["purchasers"],
                            "treatment_purchasers": treatment["purchasers"],
                            "control_units": control["units"],
                            "treatment_units": treatment["units"],
                            "control_conversion_rate": round(control_rate, 6),
                            "treatment_conversion_rate": round(treatment_rate, 6),
                            "absolute_conversion_difference": round(
                                treatment_rate - control_rate, 6
                            ),
                        }
                    )
                stratified_statistics_by_experiment[experiment_id] = {
                    "status": (
                        evidence_status
                        if evidence_status != "complete"
                        else "complete"
                        if any(
                            row["status"] == "descriptive"
                            for row in stratum_rows
                        )
                        else "insufficient_variant_coverage"
                    ),
                    "dimension": stratify_by,
                    "strata": stratum_rows,
                }
        if adjust_by is not None and "price_experiment_outcomes" in row_counts:
            standardized_rows = await fetch_all(
                f"""
                SELECT o.experiment_id,
                       COALESCE({USER_PROFILE_STRATIFICATION_FIELDS[adjust_by]}::text,
                                'unknown') AS stratum,
                       o.variant,
                       COUNT(*) AS outcome_users,
                       COUNT(*) FILTER (WHERE o.purchased = 1) AS outcome_purchasers,
                       COALESCE(SUM(o.units), 0) AS outcome_units
                FROM commerce.dataset_price_experiment_outcomes o
                LEFT JOIN commerce.dataset_user_profiles p
                  ON p.dataset_id = o.dataset_id AND p.user_id = o.user_id
                WHERE o.dataset_id = %s {outcome_clause}
                GROUP BY o.experiment_id, stratum, o.variant
                ORDER BY o.experiment_id, stratum, o.variant
                """,
                (dataset_id, *outcome_params),
            )
            standardization_status = "available" if standardized_rows else "not_provided"
            standardized_groups: dict[str, dict[str, dict[str, dict[str, int]]]] = {}
            for row in standardized_rows:
                experiment_id = str(row["experiment_id"])
                stratum = str(row["stratum"] or "unknown")
                variant = str(row["variant"])
                standardized_groups.setdefault(experiment_id, {}).setdefault(
                    stratum, {}
                )[variant] = {
                    "users": int(row["outcome_users"] or 0),
                    "purchasers": int(row["outcome_purchasers"] or 0),
                    "units": int(row["outcome_units"] or 0),
                }
            for experiment_id, strata in standardized_groups.items():
                evidence_status = outcome_evidence_by_experiment.get(
                    experiment_id, {}
                ).get("status", "incomplete")
                total_users = sum(
                    int(variant_data.get("users", 0))
                    for variants in strata.values()
                    for variant_data in variants.values()
                )
                missing_variant_stratum = any(
                    not variants.get("control") or not variants.get("treatment")
                    for variants in strata.values()
                )
                unknown_users = sum(
                    int(variant_data.get("users", 0))
                    for variant_data in strata.get("unknown", {}).values()
                )
                stratum_rows: list[dict[str, Any]] = []
                adjusted_control_rate = 0.0
                adjusted_treatment_rate = 0.0
                for stratum, variants in strata.items():
                    control = variants.get("control")
                    treatment = variants.get("treatment")
                    stratum_users = sum(
                        int(variant_data.get("users", 0))
                        for variant_data in variants.values()
                    )
                    weight = stratum_users / total_users if total_users else None
                    control_rate = (
                        control["purchasers"] / control["users"]
                        if control and control["users"]
                        else None
                    )
                    treatment_rate = (
                        treatment["purchasers"] / treatment["users"]
                        if treatment and treatment["users"]
                        else None
                    )
                    if (
                        weight is not None
                        and control_rate is not None
                        and treatment_rate is not None
                    ):
                        adjusted_control_rate += weight * control_rate
                        adjusted_treatment_rate += weight * treatment_rate
                    stratum_rows.append(
                        {
                            "stratum": stratum,
                            "population_weight": (
                                round(weight, 6) if weight is not None else None
                            ),
                            "control_users": control["users"] if control else None,
                            "treatment_users": treatment["users"] if treatment else None,
                            "control_purchasers": (
                                control["purchasers"] if control else None
                            ),
                            "treatment_purchasers": (
                                treatment["purchasers"] if treatment else None
                            ),
                            "control_conversion_rate": (
                                round(control_rate, 6) if control_rate is not None else None
                            ),
                            "treatment_conversion_rate": (
                                round(treatment_rate, 6)
                                if treatment_rate is not None
                                else None
                            ),
                        }
                    )
                if evidence_status != "complete":
                    status = evidence_status
                elif missing_variant_stratum or not total_users:
                    status = "insufficient_variant_coverage"
                elif unknown_users:
                    status = "partial_profile_coverage"
                else:
                    status = "descriptive_standardized"
                has_adjusted_values = status in {
                    "descriptive_standardized",
                    "partial_profile_coverage",
                }
                standardized_statistics_by_experiment[experiment_id] = {
                    "status": status,
                    "dimension": adjust_by,
                    "method": "pooled_stratum_standardization",
                    "standardization_population_users": total_users,
                    "unknown_user_count": unknown_users,
                    "control_standardized_conversion_rate": (
                        round(adjusted_control_rate, 6) if has_adjusted_values else None
                    ),
                    "treatment_standardized_conversion_rate": (
                        round(adjusted_treatment_rate, 6) if has_adjusted_values else None
                    ),
                    "absolute_standardized_conversion_difference": (
                        round(adjusted_treatment_rate - adjusted_control_rate, 6)
                        if has_adjusted_values
                        else None
                    ),
                    "strata": stratum_rows,
                    "explanation": (
                        "使用对照组和处理组合并后的分层用户分布作为权重；"
                        "这是描述性标准化参考，不是正式因果调整。"
                    ),
                }
        for result in experiment_results:
            result["assignment_evidence"] = assignment_evidence_by_experiment.get(
                result["experiment_id"],
                {
                    "status": "not_available",
                    "assignment_rows": 0,
                    "assigned_users": 0,
                    "control_assigned_users": 0,
                    "treatment_assigned_users": 0,
                    "balance_ratio": None,
                    "duplicate_assignment_count": 0,
                    "allocation_methods": None,
                    "synthetic": None,
                    "has_observed_rows": False,
                },
            )
            result["outcome_evidence"] = outcome_evidence_by_experiment.get(
                result["experiment_id"],
                {
                    "status": "not_provided",
                    "outcome_rows": 0,
                    "outcome_users": 0,
                    "assigned_users": result["assignment_evidence"].get("assigned_users", 0),
                    "coverage_ratio": 0.0,
                    "outcome_purchasers": 0,
                    "outcome_units": 0,
                    "outcome_from": None,
                    "outcome_to": None,
                    "synthetic": None,
                    "has_observed_rows": False,
                },
            )
            result["outcome_statistics"] = outcome_statistics_by_experiment.get(
                result["experiment_id"],
                {
                    "status": result["outcome_evidence"]["status"],
                    "control_users": None,
                    "treatment_users": None,
                    "control_purchasers": None,
                    "treatment_purchasers": None,
                    "control_units": None,
                    "treatment_units": None,
                    "control_conversion_rate": None,
                    "treatment_conversion_rate": None,
                    "absolute_conversion_lift": None,
                    "absolute_conversion_lift_ci_low": None,
                    "absolute_conversion_lift_ci_high": None,
                    "confidence_level": None,
                    "p_value": None,
                    "z_score": None,
                    "sample_status": "not_ready",
                    "significance_status": "not_ready",
                    "adjusted_p_value": None,
                    "multiple_testing_significance_status": "not_ready",
                },
            )
            result["stratified_statistics"] = stratified_statistics_by_experiment.get(
                result["experiment_id"],
                {
                    "status": (
                        result["outcome_evidence"]["status"]
                        if result["outcome_evidence"]["status"] in {
                            "not_provided",
                            "incomplete",
                        }
                        else stratification_status
                    ),
                    "dimension": stratify_by,
                    "strata": [],
                },
            )
            result["assignment_balance"] = assignment_balance_by_experiment.get(
                result["experiment_id"],
                {
                    "status": (
                        "not_provided"
                        if assignment_balance_status == "not_provided"
                        else assignment_balance_status
                    ),
                    "dimension": balance_by,
                    "control_users": None,
                    "treatment_users": None,
                    "unknown_user_count": None,
                    "strata": [],
                    "explanation": (
                        "当前没有用户分组记录，无法检查两组人群构成。"
                        if assignment_balance_status == "not_provided"
                        else "当前未请求用户分配平衡检查。"
                    ),
                },
            )
            result["standardized_statistics"] = standardized_statistics_by_experiment.get(
                result["experiment_id"],
                {
                    "status": (
                        result["outcome_evidence"]["status"]
                        if result["outcome_evidence"]["status"] in {
                            "not_provided",
                            "incomplete",
                        }
                        else "insufficient_variant_coverage"
                        if standardization_status == "available"
                        else standardization_status
                    ),
                    "dimension": adjust_by,
                    "method": "pooled_stratum_standardization",
                    "standardization_population_users": None,
                    "unknown_user_count": None,
                    "control_standardized_conversion_rate": None,
                    "treatment_standardized_conversion_rate": None,
                    "absolute_standardized_conversion_difference": None,
                    "strata": [],
                    "explanation": (
                        "当前没有完整用户结果，无法进行分层标准化。"
                        if result["outcome_evidence"]["status"] != "complete"
                        else "当前未请求分层标准化。"
                    ),
                },
            )
            assignment_status = result["assignment_evidence"]["status"]
            outcome_status = result["outcome_evidence"]["status"]
            result["causal_readiness"] = (
                "ready_for_user_level_review"
                if (
                    not result["synthetic"]
                    and assignment_status == "declared_randomized"
                    and outcome_status == "complete"
                    and result["outcome_evidence"]["has_observed_rows"]
                )
                else "aggregate_reference_only"
                if outcome_status == "not_provided"
                else "incomplete_user_outcomes"
            )
            analysis_definition_status = (
                "not_ready"
                if outcome_status != "complete"
                else "ready_for_user_level_review"
                if result["causal_readiness"] == "ready_for_user_level_review"
                else "descriptive_only"
            )
            result["analysis_definition"] = {
                "status": analysis_definition_status,
                "population": "有实验分组记录的用户",
                "unit": "user",
                "control_variant": "control",
                "treatment_variant": "treatment",
                "outcome": "结果窗口内是否购买（purchased=1）",
                "outcome_window": {
                    "from": result["outcome_evidence"]["outcome_from"],
                    "to": result["outcome_evidence"]["outcome_to"],
                },
                "effect_measure": "absolute_purchase_rate_difference",
                "effect_direction": "treatment_minus_control",
                "effect_measure_label": "购买率差异（处理组 - 对照组）",
                "covariate_adjustment": "none",
                "covariate_adjustment_label": "未做协变量调整",
                "explanation": (
                    "当前定义可以复核用户级结果，但仍需结合实验设计和业务约束；"
                    "未做协变量调整，不代表已经证明因果效果。"
                    if analysis_definition_status == "ready_for_user_level_review"
                    else "当前只能作为描述性参考，不能把结果解释为正式因果效果。"
                    if analysis_definition_status == "descriptive_only"
                    else "缺少完整用户结果，暂时不能按该口径复核实验效果。"
                ),
            }
    if experiment_results:
        experiment_status = "synthetic_experiment_reference" if any(
            result["synthetic"] for result in experiment_results
        ) else "experimental_reference"
        experiment_explanation = (
            "存在明确的对照组、处理组、价格、曝光人数和购买人数，可计算两组购买率差异。"
            "当前结果仍需结合随机分组证据、实验周期和业务约束复核；合成记录不能替代真实线上实验。"
            if experiment_status == "synthetic_experiment_reference"
            else (
                "存在明确实验分组和曝光人数，可计算两组购买率差异；"
                "结果仍需结合实验设计和业务约束复核。"
            )
        )
        experiment_required_for_estimation: list[str] = []
    else:
        experiment_status = "insufficient_data_for_experiment"
        experiment_explanation = (
            "当前数据没有同时包含对照组和处理组的价格实验观察，不能计算实验组购买率差异，"
            "也不能把观察性价格关系解释成因果结论。"
        )
        experiment_required_for_estimation = [
            "明确的对照组和处理组",
            "每组曝光人数",
            "每组购买人数或购买率",
            "分组方式与实验时间范围",
        ]
    p_values = [
        result["outcome_statistics"].get("p_value")
        for result in experiment_results
    ]
    comparable_p_value_count = sum(value is not None for value in p_values)
    if len(experiment_results) > 1 and comparable_p_value_count > 1:
        adjusted_p_values = _benjamini_hochberg(p_values)
        for result, adjusted_p_value in zip(
            experiment_results, adjusted_p_values, strict=True
        ):
            statistics = result["outcome_statistics"]
            statistics["adjusted_p_value"] = adjusted_p_value
            if adjusted_p_value is None:
                statistics["multiple_testing_significance_status"] = "not_ready"
            elif statistics["sample_status"] != "adequate":
                statistics["multiple_testing_significance_status"] = "small_sample"
            elif adjusted_p_value < 0.05:
                statistics["multiple_testing_significance_status"] = (
                    "significant_after_fdr"
                )
            else:
                statistics["multiple_testing_significance_status"] = (
                    "not_significant_after_fdr"
                )
        multiple_testing = {
            "status": "adjusted",
            "method": "benjamini_hochberg_fdr",
            "alpha": 0.05,
            "experiment_count": len(experiment_results),
            "tested_experiment_count": comparable_p_value_count,
            "adjusted": True,
            "explanation": (
                "当前多个完整实验的 p 值已使用 Benjamini-Hochberg 方法进行 FDR 校正；"
                "校正结果仍不是因果结论。"
            ),
        }
    elif len(experiment_results) > 1:
        multiple_testing = {
            "status": "not_ready",
            "method": None,
            "alpha": 0.05,
            "experiment_count": len(experiment_results),
            "tested_experiment_count": comparable_p_value_count,
            "adjusted": False,
            "explanation": (
                "当前多个实验中没有足够的完整用户级 p 值可做多重检验校正；"
                "请先补齐 outcomes。"
            ),
        }
    elif len(experiment_results) == 1:
        multiple_testing = {
            "status": "single_experiment",
            "method": None,
            "alpha": 0.05,
            "experiment_count": 1,
            "tested_experiment_count": comparable_p_value_count,
            "adjusted": False,
            "explanation": "当前只有一个可比较实验，未触发多重检验校正。",
        }
    else:
        multiple_testing = {
            "status": "not_applicable",
            "method": None,
            "alpha": 0.05,
            "experiment_count": 0,
            "tested_experiment_count": 0,
            "adjusted": False,
            "explanation": "当前没有可比较的对照组和处理组实验。",
        }
    stratification = {
        "status": stratification_status,
        "dimension": stratify_by,
        "supported_dimensions": sorted(USER_PROFILE_STRATIFICATION_FIELDS),
        "explanation": (
            "分层结果是用户画像维度下的描述性统计，不代表分层因果效果。"
            if stratification_status == "available"
            else "当前未请求分层统计。"
            if stratification_status == "not_requested"
            else "当前没有完整用户结果或用户画像，无法生成分层统计。"
        ),
    }
    assignment_balance = {
        "status": assignment_balance_status,
        "dimension": balance_by,
        "supported_dimensions": sorted(USER_PROFILE_STRATIFICATION_FIELDS),
        "explanation": (
            "平衡检查只描述对照组和处理组的用户画像构成，不证明随机化，也不替代正式因果分析。"
            if assignment_balance_status == "available"
            else "当前未请求用户分配平衡检查。"
            if assignment_balance_status == "not_requested"
            else "当前没有用户分组记录，无法检查两组人群构成。"
        ),
    }
    analysis_definition = {
        "status": "available" if experiment_results else "not_available",
        "unit": "user",
        "outcome": "结果窗口内是否购买（purchased=1）",
        "effect_measure": "absolute_purchase_rate_difference",
        "effect_direction": "treatment_minus_control",
        "effect_measure_label": "购买率差异（处理组 - 对照组）",
        "covariate_adjustment": "none",
        "covariate_adjustment_label": "未做协变量调整",
        "supported_statuses": [
            "ready_for_user_level_review",
            "descriptive_only",
            "not_ready",
        ],
        "explanation": (
            "这是用户级实验结果的固定分析口径；当前未做协变量调整，"
            "不等于已经证明因果效果。"
            if experiment_results
            else "当前没有可比较的实验结果，暂不提供用户级分析口径。"
        ),
    }
    standardization = {
        "status": standardization_status,
        "dimension": adjust_by,
        "method": "pooled_stratum_standardization",
        "supported_dimensions": sorted(USER_PROFILE_STRATIFICATION_FIELDS),
        "explanation": (
            "分层标准化使用两组用户合并后的画像分布作为权重；"
            "结果是描述性参考，不是正式因果调整。"
            if standardization_status == "available"
            else "当前未请求分层标准化。"
            if standardization_status == "not_requested"
            else "当前没有完整用户结果，无法进行分层标准化。"
        ),
    }
    page_count = max((len(all_item_elasticities) + limit - 1) // limit, 1)
    page = min(max(page, 1), page_count)
    start = (page - 1) * limit
    item_elasticities = all_item_elasticities[start : start + limit]
    return _response(
        dataset_id,
        contract,
        period=window,
        scope=scope,
        status=status,
        elasticity_estimate=(
            round(average_elasticity, 4) if average_elasticity is not None else None
        ),
        estimation_method="log_demand_on_log_price" if all_item_elasticities else None,
        item_elasticities=item_elasticities,
        eligible_item_count=len(all_item_elasticities),
        page=page,
        page_size=limit,
        page_count=page_count,
        selected_price_band=price_band,
        explanation=explanation,
        required_for_estimation=required_for_estimation,
        experiment_status=experiment_status,
        experiment_results=experiment_results,
        eligible_experiment_count=len(experiment_results),
        experiment_explanation=experiment_explanation,
        experiment_required_for_estimation=experiment_required_for_estimation,
        multiple_testing=multiple_testing,
        stratification=stratification,
        stratify_by=stratify_by,
        assignment_balance=assignment_balance,
        balance_by=balance_by,
        analysis_definition=analysis_definition,
        standardization=standardization,
        adjust_by=adjust_by,
        price_band_comparison=bands,
    )


async def analytics_drilldown(
    dataset_id: str,
    dimension: str,
    value: str,
    limit: int = 20,
    filter_dimension: str | None = None,
    filter_value: str | None = None,
) -> dict[str, Any]:
    """为多轮 Agent/页面下钻提供稳定的维度上下文和下一步提示。"""

    if dimension not in {"channel", "campaign", "category", "item", "user"}:
        raise ValueError("下钻维度必须是 channel、campaign、category、item 或 user")
    if not value.strip():
        raise ValueError("下钻值不能为空")
    filter_dimension, filter_value, filter_normalized = _normalize_scope(
        filter_dimension,
        filter_value,
        supported=ITEM_SCOPE_DIMENSIONS,
    )
    if filter_dimension and dimension not in {"channel", "campaign"}:
        raise ValueError("父级筛选仅支持进入渠道或活动明细")
    contract = await _contract(dataset_id)

    if dimension == "category":
        try:
            category_id = int(value)
        except ValueError as error:
            raise ValueError("类目下钻值必须是数字 category_id") from error
        rows = await fetch_all(
            """
            WITH sales AS (
              SELECT COUNT(DISTINCT o.order_id) AS orders,
                     COUNT(DISTINCT o.user_id) AS users,
                     COALESCE(SUM(o.quantity), 0) AS units,
                     COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales
              FROM commerce.dataset_orders o
              JOIN commerce.dataset_item_economics i
                ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id
              WHERE o.dataset_id = %s AND i.category_id = %s
            ), behavior AS (
              SELECT
                COUNT(*) FILTER (WHERE behavior_type = 'pv') AS pv,
                COUNT(*) FILTER (WHERE behavior_type = 'fav') AS fav,
                COUNT(*) FILTER (WHERE behavior_type = 'cart') AS cart,
                COUNT(*) FILTER (WHERE behavior_type = 'buy') AS buy
              FROM commerce.dataset_behavior_events
              WHERE dataset_id = %s AND category_id = %s
            )
            SELECT %s AS category_id, s.*, b.pv, b.fav, b.cart, b.buy
            FROM sales s CROSS JOIN behavior b
            """,
            (dataset_id, category_id, dataset_id, category_id, category_id),
        )
        results = [
            {
                **row,
                "orders": int(row["orders"] or 0),
                "users": int(row["users"] or 0),
                "units": int(row["units"] or 0),
                "net_sales": round(_number(row["net_sales"]), 2),
                "pv": int(row["pv"] or 0),
                "fav": int(row["fav"] or 0),
                "cart": int(row["cart"] or 0),
                "buy": int(row["buy"] or 0),
                "buy_conversion": round(
                    int(row["buy"] or 0) / int(row["pv"] or 0), 6
                    if int(row["pv"] or 0) > 0 else 0.0
                ),
            }
            for row in rows
        ]
        next_questions = [
            "查看该类目下浏览量最高的商品",
            "比较该类目的购买转化率",
            "查看该类目的库存风险",
        ]
        action_suggestions = [
            "先查看该类目中浏览量高但购买较少的商品",
            "再结合库存和价格带判断是商品页、价格还是库存问题",
        ]
    elif dimension in {"channel", "campaign"}:
        column = "channel_id" if dimension == "channel" else "campaign_id"
        scope_join = ""
        scope_clause = ""
        scope_params: tuple[int | str, ...] = ()
        if filter_dimension == "category" and filter_normalized is not None:
            scope_join = (
                " JOIN commerce.dataset_item_economics i"
                " ON i.dataset_id = o.dataset_id AND i.item_id = o.item_id"
            )
            scope_clause = " AND i.category_id = %s"
            scope_params = (filter_normalized,)
        elif filter_dimension == "item" and filter_normalized is not None:
            scope_clause = " AND o.item_id = %s"
            scope_params = (filter_normalized,)
        rows = await fetch_all(
            f"""
            SELECT o.{column} AS dimension_value,
                   COUNT(DISTINCT o.order_id) AS orders,
                   COUNT(DISTINCT o.user_id) AS users,
                   COALESCE(SUM(o.quantity), 0) AS units,
                   COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales
            FROM commerce.dataset_orders o
            """
            + scope_join
            + f"""
            WHERE o.dataset_id = %s AND o.{column} = %s{scope_clause}
            GROUP BY o.{column}
            """,
            (dataset_id, value, *scope_params),
        )
        results = [
            {
                **row,
                "orders": int(row["orders"] or 0),
                "users": int(row["users"] or 0),
                "units": int(row["units"] or 0),
                "net_sales": round(_number(row["net_sales"]), 2),
            }
            for row in rows
        ]
        next_questions = [
            "继续按商品查看销量和库存",
            "查看该维度的毛利贡献",
            "对比其他渠道或活动",
        ]
        action_suggestions = [
            "先查看该渠道或活动带来的商品和购买表现",
            "结合订单转化率与估算销售额判断是否需要继续观察",
        ]
    elif dimension == "item":
        try:
            item_id = int(value)
        except ValueError as error:
            raise ValueError("商品下钻值必须是数字 item_id") from error
        rows = await fetch_all(
            """
            WITH sales AS (
              SELECT COUNT(DISTINCT order_id) AS orders,
                     COUNT(DISTINCT user_id) AS users,
                     COALESCE(SUM(quantity), 0) AS units,
                     COALESCE(SUM(quantity * selling_price - refund_amount), 0) AS net_sales,
                     MIN(ordered_at)::date AS first_order_date,
                     MAX(ordered_at)::date AS last_order_date
              FROM commerce.dataset_orders
              WHERE dataset_id = %s AND item_id = %s
            ), inventory AS (
              SELECT closing_stock, sold_qty, snapshot_date
              FROM commerce.dataset_inventory_snapshots
              WHERE dataset_id = %s AND item_id = %s
              ORDER BY snapshot_date DESC
              LIMIT 1
            ), behavior AS (
              SELECT
                COUNT(*) FILTER (WHERE behavior_type = 'pv') AS pv,
                COUNT(*) FILTER (WHERE behavior_type = 'fav') AS fav,
                COUNT(*) FILTER (WHERE behavior_type = 'cart') AS cart,
                COUNT(*) FILTER (WHERE behavior_type = 'buy') AS buy
              FROM commerce.dataset_behavior_events
              WHERE dataset_id = %s AND item_id = %s
            )
            SELECT %s AS item_id, s.*, i.closing_stock, i.sold_qty, i.snapshot_date,
                   b.pv, b.fav, b.cart, b.buy
            FROM sales s LEFT JOIN inventory i ON true CROSS JOIN behavior b
            """,
            (dataset_id, item_id, dataset_id, item_id, dataset_id, item_id, item_id),
        )
        results = [
            {
                **row,
                "orders": int(row["orders"] or 0),
                "users": int(row["users"] or 0),
                "units": int(row["units"] or 0),
                "net_sales": round(_number(row["net_sales"]), 2),
                "closing_stock": int(row["closing_stock"] or 0),
                "sold_qty": int(row["sold_qty"] or 0),
                "first_order_date": _iso(row["first_order_date"]),
                "last_order_date": _iso(row["last_order_date"]),
                "snapshot_date": _iso(row["snapshot_date"]),
                "pv": int(row["pv"] or 0),
                "fav": int(row["fav"] or 0),
                "cart": int(row["cart"] or 0),
                "buy": int(row["buy"] or 0),
                "buy_conversion": round(
                    int(row["buy"] or 0) / int(row["pv"] or 0), 6
                    if int(row["pv"] or 0) > 0 else 0.0
                ),
            }
            for row in rows
        ]
        next_questions = [
            "查看该商品所属渠道和活动",
            "比较该商品所在价格带",
            "查看同类目商品表现",
            "查看该商品的浏览到购买转化",
        ]
        action_suggestions = [
            "优先检查商品页、价格和活动信息是否影响购买",
            "结合结存库存、窗口销量和购买转化判断库存问题",
        ]
    else:
        try:
            user_id = int(value)
        except ValueError as error:
            raise ValueError("用户下钻值必须是数字 user_id") from error
        rows = await fetch_all(
            """
            SELECT o.user_id, p.age_band, p.city_tier, p.member_level,
                   COUNT(DISTINCT o.order_id) AS orders,
                   COALESCE(SUM(o.quantity), 0) AS units,
                   COALESCE(SUM(o.quantity * o.selling_price - o.refund_amount), 0) AS net_sales,
                   MIN(o.ordered_at)::date AS first_order_date,
                   MAX(o.ordered_at)::date AS last_order_date
            FROM commerce.dataset_orders o
            LEFT JOIN commerce.dataset_user_profiles p
              ON p.dataset_id = o.dataset_id AND p.user_id = o.user_id
            WHERE o.dataset_id = %s AND o.user_id = %s
            GROUP BY o.user_id, p.age_band, p.city_tier, p.member_level
            """,
            (dataset_id, user_id),
        )
        results = [
            {
                **row,
                "orders": int(row["orders"] or 0),
                "units": int(row["units"] or 0),
                "net_sales": round(_number(row["net_sales"]), 2),
                "first_order_date": _iso(row["first_order_date"]),
                "last_order_date": _iso(row["last_order_date"]),
            }
            for row in rows
        ]
        next_questions = [
            "查看该用户最近购买的商品",
            "查看该用户来自哪个渠道",
            "查看该用户的 RFM 分群",
        ]
        action_suggestions = [
            "结合最近购买时间和购买次数判断是否需要触达",
            "查看最近购买的商品，决定后续推荐或服务内容",
        ]
    return _response(
        dataset_id,
        contract,
        context={
            "dimension": dimension,
            "value": value,
            **(
                {"filter_dimension": filter_dimension, "filter_value": filter_value}
                if filter_dimension and filter_value
                else {}
            ),
        },
        context_url=(
            "/analytics-workbench?view=drilldown&dataset_id="
            f"{quote(dataset_id)}&dimension={quote(dimension)}&value={quote(value)}"
            + (
                f"&filter_dimension={quote(filter_dimension)}&filter_value={quote(filter_value)}"
                if filter_dimension and filter_value
                else ""
            )
        ),
        results=results[:limit],
        next_questions=next_questions,
        action_suggestions=action_suggestions,
    )
