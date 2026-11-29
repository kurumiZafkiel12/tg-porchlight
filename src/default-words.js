'use strict';

/**
 * 内置预设屏蔽词（适用于 Telegram 场景）
 *
 * 按常见广告类型分组；匹配时做 NFKC 归一化 + 子串匹配（见 db.js normalizeText），
 * 因此大小写、全角写法都会命中。默认宁多勿漏——每个词都可以在 🗒️ 屏蔽词面板
 * 一键删除，也可以用「📥 补全预设词」按钮随时恢复缺失项。
 *
 * 如果不想要预置，环境变量 DEFAULT_WORDS=false 可整体关闭。
 */

const CATEGORY_CRYPTO = [
  // 币圈 / 虚拟货币
  'usdt', '币圈', '币安', '比特币', '以太坊', '加密货币', '虚拟货币', '数字货币',
  '挖矿', '质押', '空投', '首码', '带单', '跟单', '出u', '收u', 'u商',
];

const CATEGORY_GAMBLING = [
  // 博彩
  '博彩', '赌博', '赌场', '赌球', '网赌', '真人荷官', '视讯', '六合彩',
  '幸运飞艇', '上分', '下分', 'gacor',
];

const CATEGORY_TASK_SCAM = [
  // 刷单 / 兼职诈骗
  '刷单', '垫付', '返利', '高佣金', '日结', '日入', '躺赚', '打字员',
  '手工活', '刷信誉', '一单一结', '兼职',
];

const CATEGORY_PROMO = [
  // 引流 / 推广 / 代理
  '引流', '群发', '涨粉', '代发', '招代理', '招加盟', '一手货源', '免费推广',
];

const CATEGORY_ADULT = [
  // 色情
  '约炮', '援交', '卖淫', '嫖娼', '裸聊', '上门服务', '全国空降', '楼凤', '凤楼',
];

const CATEGORY_SCAM_PHRASES = [
  // 诈骗话术 / 诱导联系方式
  '加微', '加微信', '加v', '加q', '加qq', '加群', '威信', '薇信', 'v信',
  '免费领取', '免费送', '零门槛', '无抵押', '秒批', '包过', '稳赚', '保本',
  '内部渠道', '内部价', '换汇', '跑分',
];

const CATEGORY_ENGLISH = [
  // 英文广告
  'casino', 'porn', 'onlyfans', 'gambling', 'forex', 'jackpot', 'betting', 'loan', 'crypto',
];

const DEFAULT_BLOCKWORDS = [
  ...CATEGORY_CRYPTO,
  ...CATEGORY_GAMBLING,
  ...CATEGORY_TASK_SCAM,
  ...CATEGORY_PROMO,
  ...CATEGORY_ADULT,
  ...CATEGORY_SCAM_PHRASES,
  ...CATEGORY_ENGLISH,
];

module.exports = { DEFAULT_BLOCKWORDS };
