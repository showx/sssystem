import { BarChart, LineChart, PieChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { type ECharts, type EChartsCoreOption, init, use } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { useEffect, useRef } from 'react';

use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, CanvasRenderer]);

export const AXIS = {
  axisLine: { lineStyle: { color: '#dfe3ec' } },
  axisTick: { show: false },
  axisLabel: { color: '#79839a', fontSize: 12 },
  splitLine: { lineStyle: { color: '#eef0f5', type: 'dashed' as const } },
};
export const TOOLTIP = {
  confine: true,
  borderWidth: 0,
  padding: [10, 12] as [number, number],
  textStyle: { color: '#1f2638', fontSize: 12 },
  extraCssText: 'box-shadow:0 6px 24px rgba(31,45,90,.16);border-radius:8px;',
};
export const LEGEND = { type: 'scroll' as const, bottom: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, itemGap: 16, textStyle: { color: '#4a5368', fontSize: 12 }, selectedMode: false as const };

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface ChartClick {
  seriesId?: string;
  dataIndex: number;
}

export function Chart({ option, onClick, label }: { option: EChartsCoreOption; onClick?: (e: ChartClick) => void; label: string }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const click = useRef(onClick);
  click.current = onClick;

  useEffect(() => {
    const c = init(el.current!);
    chart.current = c;
    c.on('click', (e) => click.current?.({ seriesId: e.seriesId, dataIndex: e.dataIndex }));
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current!);
    return () => {
      ro.disconnect();
      c.dispose();
      chart.current = null;
    };
  }, []);
  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={el} role="img" aria-label={label} style={{ width: '100%', height: '100%', minHeight: 0 }} />;
}
