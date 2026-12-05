'use client';
import { LineChart, Line, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Counts } from '@/lib/workbench/marketplace/contracts';
export function MarketplaceTrend({ rows }: { rows: { day: string; report: Counts | null }[] }) {
  const data = rows.map(({ day, report }) => ({
    day: day.slice(5),
    impressions: report?.impressions ?? null,
    clicks: report?.clicks ?? null,
    orders: report?.orders ?? null,
    units: report?.units ?? null,
  }));
  return (
    <div className="h-72 min-w-0" aria-label="按业务日展示曝光、点击、订单及售出件数，缺报处留空">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis dataKey="day" />
          <YAxis width={50} allowDecimals={false} />
          <Tooltip />
          <Legend />
          {(
            [
              ['impressions', '曝光次数', '#4c70c8'],
              ['clicks', '点击次数', '#25816b'],
              ['orders', '订单数', '#a85b21'],
              ['units', '售出件数', '#8955a0'],
            ] as const
          ).map(([key, label, color]) => (
            <Line
              key={key}
              dataKey={key}
              name={label}
              stroke={color}
              strokeWidth={2}
              dot={{ r: 2 }}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
