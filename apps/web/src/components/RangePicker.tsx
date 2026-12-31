import { CalendarOutlined } from '@ant-design/icons';
import { type DateBound, type DateRange, describeRange } from '@gda/shared';
import { Button, DatePicker, InputNumber, Popover, Select } from 'antd';
import dayjs from 'dayjs';
import { useState } from 'react';

const rel = (start: number, end: number): DateRange => ({ start: { type: 'rel', days: start }, end: { type: 'rel', days: end } });
const PRESETS = [rel(0, 0), rel(1, 1), rel(2, 0), rel(6, 0), rel(13, 0), rel(29, 0), rel(3, 1), rel(7, 1), rel(14, 1), rel(30, 1)];

function Bound({ value, onChange, label }: { value: DateBound; onChange: (b: DateBound) => void; label: string }) {
  return (
    <div className="range-bound">
      <span>{label}</span>
      <Select
        size="small"
        aria-label={`${label}类型`}
        value={value.type}
        onChange={(t) => onChange(t === 'rel' ? { type: 'rel', days: 1 } : { type: 'abs', date: dayjs().format('YYYY-MM-DD') })}
        options={[
          { value: 'abs', label: '固定日期' },
          { value: 'rel', label: '相对今天' },
        ]}
        style={{ width: 96 }}
      />
      {value.type === 'abs' ? (
        <DatePicker size="small" aria-label={label} allowClear={false} value={dayjs(value.date)} onChange={(d) => d && onChange({ type: 'abs', date: d.format('YYYY-MM-DD') })} style={{ width: 130 }} />
      ) : (
        <InputNumber size="small" aria-label={label} min={0} max={3650} precision={0} value={value.days} onChange={(n) => onChange({ type: 'rel', days: n ?? 0 })} suffix="天前" style={{ width: 130 }} />
      )}
    </div>
  );
}

export function RangePicker({ value, onChange, onClear, placeholder }: { value: DateRange | null; onChange: (r: DateRange) => void; onClear?: () => void; placeholder?: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange>(value ?? rel(6, 0));
  const apply = (r: DateRange) => {
    onChange(r);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setDraft(value ?? rel(6, 0));
      }}
      trigger="click"
      placement="bottomLeft"
      content={
        <div className="range-pop">
          <div className="range-presets">
            {PRESETS.map((p) => {
              const text = describeRange(p);
              return (
                <Button key={text} size="small" type={value && describeRange(value) === text ? 'primary' : 'default'} onClick={() => apply(p)}>
                  {text}
                </Button>
              );
            })}
          </div>
          <Bound label="开始" value={draft.start} onChange={(start) => setDraft({ ...draft, start })} />
          <Bound label="结束" value={draft.end} onChange={(end) => setDraft({ ...draft, end })} />
          <div className="range-foot">
            {onClear && value && (
              <Button
                size="small"
                type="link"
                onClick={() => {
                  onClear();
                  setOpen(false);
                }}
              >
                恢复各报表自己的时间
              </Button>
            )}
            <Button size="small" type="primary" onClick={() => apply(draft)}>
              应用
            </Button>
          </div>
        </div>
      }
    >
      <Button icon={<CalendarOutlined />}>{value ? describeRange(value) : placeholder}</Button>
    </Popover>
  );
}
