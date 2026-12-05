'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { configurationSnapshot } from '@/lib/workbench/agents/configuration';
import type { AgentDefinition, AgentDraft } from '@/lib/workbench/agents/contracts';
import { agentRequest, secondary } from './client';

type Source = { id: string; revision: number; version?: number; definition: AgentDefinition };

export function ConfigurationActions({
  workspaceId,
  source,
  editable,
}: {
  workspaceId: string;
  source?: Source;
  editable: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmRestore, setConfirmRestore] = useState(false);

  function download() {
    if (!source) return;
    const blob = new Blob([JSON.stringify(configurationSnapshot(source.definition), null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download =
      'agent-' + source.id + (source.version ? '-v' + source.version : '-draft-' + source.revision) + '.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function apply(action: 'copy' | 'restore' | 'import', file?: File) {
    setBusy(true);
    setNotice('');
    try {
      let result: { agent: AgentDraft };
      if (action === 'import' && file) {
        if (file.size > 128 * 1024) throw new Error('配置文件超过 128 KiB。');
        result = await agentRequest(workspaceId, '/import', 'POST', JSON.parse(await file.text()));
      } else {
        if (!source) return;
        const payload =
          action === 'restore'
            ? { action, version: source.version, revision: source.revision }
            : source.version
              ? { action, version: source.version }
              : { action, revision: source.revision };
        result = await agentRequest(workspaceId, '/' + source.id + '/configuration', 'POST', payload);
      }
      setConfirmRestore(false);
      setNotice(action === 'restore' ? '已将版本配置恢复至草稿。' : '已创建新草稿。');
      router.push(
        '/workbench/agents?' + new URLSearchParams({ workspace_id: workspaceId, agent_id: result.agent.id }),
      );
      router.refresh();
    } catch (error) {
      setNotice(
        error instanceof SyntaxError
          ? '文件不是有效 JSON。'
          : error instanceof Error
            ? error.message
            : '配置操作失败。',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {source && (
          <button type="button" className={secondary} onClick={download}>
            导出{source.version ? '此版本' : '已保存草稿'}
          </button>
        )}
        {source && editable && (
          <button type="button" className={secondary} disabled={busy} onClick={() => void apply('copy')}>
            复制{source.version ? '此版本' : '已保存草稿'}
          </button>
        )}
        {source?.version && editable && (
          <button type="button" className={secondary} disabled={busy} onClick={() => setConfirmRestore(true)}>
            回退到 v{source.version}
          </button>
        )}
        {editable && (
          <label className={secondary + ' cursor-pointer focus-within:ring-2'}>
            导入为新助手
            <input
              className="sr-only"
              type="file"
              accept=".json,application/json"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void apply('import', file);
              }}
            />
          </label>
        )}
      </div>
      {confirmRestore && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
          <span>将用 v{source?.version} 替换当前草稿。发布后，新会话可选择新版本。</span>
          <button type="button" className={secondary} disabled={busy} onClick={() => void apply('restore')}>
            确认恢复草稿
          </button>
          <button
            type="button"
            className={secondary}
            disabled={busy}
            onClick={() => setConfirmRestore(false)}
          >
            取消
          </button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
