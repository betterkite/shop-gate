export const workbenchSections = [
  { path: '/workbench', label: '工作空间', group: '工作', detail: '选择项目和协作者' },
  { path: '/workbench/chat', label: '助手对话', group: '工作', detail: '与已发布的助手连续交流' },
  { path: '/workbench/flows', label: '协作流程', group: '工作', detail: '编排步骤、分配复核人并跟踪运行' },
  { path: '/workbench/boards', label: '我的看板', group: '工作', detail: '整理带有取数依据的经营结果' },
  {
    path: '/workbench/projects',
    label: '项目与成果',
    group: '工作',
    detail: '打开项目文件、预览和已发布成果',
  },
  { path: '/workbench/agents', label: 'Agent 工作室', group: '设计', detail: '配置助手并发布可追溯的版本' },
  { path: '/workbench/automation', label: '计划与交付', group: '设计', detail: '安排运行时间并查看交付回执' },
  { path: '/workbench/connections', label: '连接器', group: '资源', detail: '管理可读取的数据源和交付渠道' },
  { path: '/workbench/library', label: '知识与技能', group: '资源', detail: '检索资料、核对来源与版本' },
  {
    path: '/workbench/evaluations',
    label: '助手评测',
    group: '管理',
    detail: '用固定问题检验助手版本的表现',
  },
  { path: '/workbench/activity', label: '运行与用量', group: '管理', detail: '核对执行记录与模型用量' },
] as const;

export function workbenchHref(path: string, workspaceId: string | null) {
  return workspaceId ? path + '?' + new URLSearchParams({ workspace_id: workspaceId }) : path;
}
