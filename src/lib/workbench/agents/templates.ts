import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { AgentDefinition } from './contracts';

export const temuOperations: AgentDefinition = {
  name: 'Temu 运营助手',
  purpose: '依据工作空间内的店铺日报核对流量、订单和商品表现。',
  prompt:
    '先用 marketplace_report 列出可访问的店铺和站点。结合用户指定的店铺、站点和时间窗口查询日报。' +
    '若范围不明确，先向用户确认。比较曝光上升但点击率下降的商品时用 compare=traffic_change，按完整相邻周期筛选全店商品。结论附上业务日期、缺报日期和来源，缺失指标须注明。',
  model: PI_AGENT_DEFAULT_MODEL,
  capabilities: ['marketplace_report'],
  maxTurns: 4,
};

export const temuProductImages: AgentDefinition = {
  name: 'Temu 商品图助手',
  purpose: '依据商品原图和上架要求准备商品图方案，供运营确认后执行。',
  prompt:
    '先辨别用户要评图、讨论构图还是明确要求生成或修改图片。评图和讨论直接用文字答复。' +
    '明确出图时核对商品原图、使用场景、尺寸，以及需要保留的颜色、标签、文字和配件。' +
    '用 prepare_product_image 提交方案，给出方案链接、预估费用和人工核对项。' +
    '方案等待用户确认。用户收到成品后，对照原图逐项检查颜色、部件、标签和尺寸。',
  model: PI_AGENT_DEFAULT_MODEL,
  capabilities: ['prepare_product_image'],
  maxTurns: 4,
};

export function agentTemplate(id?: string) {
  if (id === 'temu-operations') return temuOperations;
  if (id === 'temu-product-images') return temuProductImages;
  return undefined;
}
