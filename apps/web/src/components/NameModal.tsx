import { Input, Modal } from 'antd';
import { useEffect, useState } from 'react';

/** 只输入一个名称的弹窗：新建、重命名共用 */
export function NameModal({ open, title, initial = '', onOk, onClose }: { open: boolean; title: string; initial?: string; onOk: (name: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onOk(name.trim());
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title={title} onCancel={onClose} onOk={() => void submit()} okText="确定" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled: !name.trim() }} destroyOnHidden width={400}>
      <Input autoFocus aria-label="名称" value={name} maxLength={60} placeholder="输入名称" onChange={(e) => setName(e.target.value)} onPressEnter={() => void submit()} />
    </Modal>
  );
}
