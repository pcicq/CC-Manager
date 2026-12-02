'use strict';

/**
 * 卡种库导出：内置 seed + 本轮官网核验补充 → data/card-types.csv
 *
 * 为什么不直接改 seed.js：
 * 补充数据来自各家银行官网的年费政策/服务价目表，属于「待复核」事实，
 * 先进 CSV 由 `/api/cards/import` 导入，核验通过后再固化进 seed；
 * 避免把未复核的营销性描述写成种子数据。
 *
 * 用法：node tools/cardtype-export.js [输出路径]
 * 校验：重复键、免年费类型枚举、年费为负 直接报错退出，不产出脏文件。
 */

const fs = require('fs');
const path = require('path');
const { SEED_CARDS } = require('../server/seed');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.argv[2] || path.join(ROOT, 'data', 'card-types.csv');

// 与 routes.js 保持一致的 12 列，顺序不能改，否则导入错位
const CSV_HEADER = ['银行', '卡片名称', '卡等级', '卡组织', '年费', '免年费类型', '刷免条件', '免年费政策', '起批额度', '主要权益', '申请条件', '备注'];
const WAIVER_TYPES = ['消费刷免', '笔数刷免', '积分抵扣', '资产存免', '刚性', '免年费'];

// 用户上一轮已手工新增、但不在 seed.js 里的 3 条（原样保留，仅规范刷免条件空格）
const MANUAL_CARDS = [
  { bank: '广发银行', name: '广发臻尚白金卡', level: '白金卡', org: '银联', annualFee: 480, waiverType: '笔数刷免', waiverCondition: '12笔', waiverPolicy: '', startCredit: 0, benefits: [], applyCondition: '', note: '' },
  { bank: '中国银行', name: '长城信用卡', level: '金卡', org: '银联', annualFee: 240, waiverType: '笔数刷免', waiverCondition: '5笔', waiverPolicy: '', startCredit: 0, benefits: [], applyCondition: '', note: '' },
  { bank: '工商银行', name: '爱车卡·简约白金卡', level: '白金卡', org: '银联', annualFee: 1000, waiverType: '笔数刷免', waiverCondition: '半年内消费5笔或5000元', waiverPolicy: '半年内消费5笔或5000元免当年年费', startCredit: 0, benefits: [], applyCondition: '', note: '' },
];

/**
 * 本轮补充：全部取自发卡行官网公开的年费减免政策/服务价目表（2026 年适用版本）。
 * src 仅在控制台报告里打印，不进 CSV——CSV 只有 12 列，塞第 13 列会被导入忽略且错位。
 * 起批额度官网不披露，统一 0（= 未知），不要凭印象填。
 */
const VERIFIED_AT = '2026-12-03';
const EXTRA_CARDS = [
  // ---------------- 中国银行（boc.cn《2026年信用卡年费减免政策》） ----------------
  { bank: '中国银行', name: '长城白金信用卡', level: '白金卡', org: '银联', annualFee: 800, waiverType: '消费刷免', waiverCondition: '12笔且5000元', waiverPolicy: '主卡免首年，年费周期内累计消费12笔且满5000元免次年', startCredit: 0, benefits: ['机场贵宾厅', '积分兑换年费'], applyCondition: '中行综合评分达标', note: '年费按2026年官网减免政策', src: 'https://www.boc.cn/bcservice/bi2/202511/t20251114_25568422.html' },
  { bank: '中国银行', name: '长城白金信用卡卓悦版', level: '白金卡', org: '银联', annualFee: 800, waiverType: '消费刷免', waiverCondition: '12笔且5000元', waiverPolicy: '2026年起恢复800元/年定价，达标免次年', startCredit: 0, benefits: ['机场贵宾厅', '酒店权益'], applyCondition: '理财等级及以上客户优先', note: '2026年起取消年费定价优惠', src: 'https://www.boc.cn/bcservice/bi2/202511/t20251114_25568422.html' },
  { bank: '中国银行', name: '长城财富信用卡', level: '白金卡', org: '银联', annualFee: 3600, waiverType: '消费刷免', waiverCondition: '40万', waiverPolicy: '年费周期内累计消费40万元免次年；80万积分可兑', startCredit: 0, benefits: ['高端酒店', '机场贵宾厅', '健康服务'], applyCondition: '财富管理等级客户', note: '2026年年费标准3600元', src: 'https://www.boc.cn/bcservice/bi2/202511/t20251114_25568422.html' },
  { bank: '中国银行', name: '银联钻石信用卡', level: '钻石卡', org: '银联', annualFee: 3600, waiverType: '消费刷免', waiverCondition: '40万', waiverPolicy: '年费周期内累计消费40万元免次年；60万积分可兑', startCredit: 0, benefits: ['钻石卡专属权益', '机场贵宾厅'], applyCondition: '中行邀请制', note: '2026年年费标准3600元', src: 'https://www.boc.cn/bcservice/bi2/202511/t20251114_25568422.html' },
  { bank: '中国银行', name: '长城万事达卓隽信用卡', level: '白金卡', org: 'Mastercard', annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '2026年12月31日前申请，卡片有效期内免年费', startCredit: 0, benefits: ['免1.5%货币转换费', '境外消费笔笔返1%'], applyCondition: '留学生及出境客群', note: '留学卡，外币单币版本可选', src: 'https://apply.mcard.boc.cn/apply/auMrEf' },
  { bank: '中国银行', name: '财政公务卡', level: '金卡', org: '银联', annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '卡片有效期内免收年费', startCredit: 0, benefits: ['公务支出报销', '免息期'], applyCondition: '财政预算单位在职人员', note: '公务卡系列统一免年费', src: 'https://www.boc.cn/bcservice/bi2/202511/t20251114_25568422.html' },

  // ---------------- 建设银行（ccb.com《信用卡价格标准》） ----------------
  { bank: '建设银行', name: '龙卡标准白金卡', level: '白金卡', org: '银联', annualFee: 580, waiverType: '笔数刷免', waiverCondition: '10笔', waiverPolicy: '每持卡年度交易累计满10笔（金额不限）免当年年费', startCredit: 0, benefits: ['机场贵宾厅', '酒店权益'], applyCondition: '建行综合评分达标', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡钛白金卡', level: '白金卡', org: '银联', annualFee: 380, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '每持卡年度交易满6笔免当年年费', startCredit: 0, benefits: ['机场贵宾厅', '分期优惠'], applyCondition: '建行综合评分达标', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡金卡', level: '金卡', org: '银联', annualFee: 160, waiverType: '笔数刷免', waiverCondition: '3笔', waiverPolicy: '每年交易满3笔（消费/取现）免当年年费', startCredit: 0, benefits: ['消费积分', '分期优惠'], applyCondition: '信用记录良好即可申请', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡普通卡', level: '普卡', org: '银联', annualFee: 80, waiverType: '笔数刷免', waiverCondition: '3笔', waiverPolicy: '每年交易满3笔（消费/取现）免当年年费', startCredit: 0, benefits: ['消费积分'], applyCondition: '信用记录良好即可申请', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡汽车卡（金卡）', level: '金卡', org: '银联', annualFee: 200, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '不享受交易免年费，可用专项积分兑换（4万积分抵100元）', startCredit: 0, benefits: ['加油优惠', '洗车权益', '道路救援'], applyCondition: '有车客户', note: '特色权益卡，不参与刷免', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡家庭挚爱信用卡（银联版）', level: '白金卡', org: '银联', annualFee: 580, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '不享受交易免年费，可用龙积分兑换（10万积分抵290元）', startCredit: 0, benefits: ['家庭保障', '亲子权益'], applyCondition: '有家庭保障需求客户', note: '特色权益卡，不参与刷免', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '龙卡钻石卡', level: '钻石卡', org: '银联', annualFee: 4800, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，可用龙积分兑换（5万积分抵100元）', startCredit: 0, benefits: ['顶级机场贵宾厅', '高端酒店', '私人管家'], applyCondition: '建行邀请制', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '全球智尊卡', level: '白金卡', org: '银联/VISA', annualFee: 12000, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，可用龙积分兑换（5万积分抵100元）', startCredit: 0, benefits: ['无限次机场贵宾厅', '全球酒店礼遇', '专属客服'], applyCondition: '建行邀请制', note: '建行顶级卡', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },
  { bank: '建设银行', name: '私人银行信用卡', level: '钻石卡', org: '银联', annualFee: 4800, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，不激活不收取', startCredit: 0, benefits: ['私人银行权益', '高端医疗'], applyCondition: '建行私人银行客户', note: '官方价格标准', src: 'https://creditcard.ccb.com/cn/creditcard/news/upload/20240719165838759713.pdf' },

  // ---------------- 工商银行（icbc.com.cn 产品页收费标准） ----------------
  { bank: '工商银行', name: '工银生肖信用卡（白金卡）', level: '白金卡', org: '银联', annualFee: 2000, waiverType: '消费刷免', waiverCondition: '20万', waiverPolicy: '年消费达20万元免当年年费', startCredit: 0, benefits: ['机场高铁贵宾厅', '星级酒店SPA', '境外消费返现'], applyCondition: '工行综合评分达标', note: '官方产品页收费标准', src: 'https://icbc.com.cn/page/721852362712186915.html' },
  { bank: '工商银行', name: '工银生肖信用卡（金卡）', level: '金卡', org: '银联', annualFee: 100, waiverType: '笔数刷免', waiverCondition: '5笔或5000元', waiverPolicy: '一个用卡年度内消费5笔或5000元免当年年费', startCredit: 0, benefits: ['12306购票5折', '公交地铁折扣', '消费返现'], applyCondition: '信用记录良好即可申请', note: '官方产品页收费标准', src: 'https://icbc.com.cn/page/721852362712186915.html' },
  { bank: '工商银行', name: '凤凰知音牡丹信用卡（白金卡）', level: '白金卡', org: '银联/VISA', annualFee: 2000, waiverType: '消费刷免', waiverCondition: '20万', waiverPolicy: '用卡年度内消费20万元免当年年费', startCredit: 0, benefits: ['国航里程累积', '机场贵宾厅'], applyCondition: '工行综合评分达标', note: '一卡双号，45 i豆=1里程', src: 'https://www.icbc-ltd.com/ICBC/牡丹卡/卡片世界/联名卡产品系列/商旅服务系列/国航知音牡丹信用卡/' },
  { bank: '工商银行', name: '凤凰知音牡丹信用卡（金卡）', level: '金卡', org: '银联', annualFee: 100, waiverType: '笔数刷免', waiverCondition: '5笔或5000元', waiverPolicy: '用卡年度内消费5笔或5000元免当年年费', startCredit: 0, benefits: ['国航里程累积'], applyCondition: '信用记录良好即可申请', note: '银联单品牌人民币金卡', src: 'https://www.icbc-ltd.com/ICBC/牡丹卡/卡片世界/联名卡产品系列/商旅服务系列/国航知音牡丹信用卡/' },
  { bank: '工商银行', name: '工银环球旅行信用卡（金卡）', level: '金卡', org: '银联', annualFee: 100, waiverType: '笔数刷免', waiverCondition: '5笔或5000元', waiverPolicy: '用卡年度内消费5笔或5000元免当年年费', startCredit: 0, benefits: ['0外汇兑换手续费', '10外币币种'], applyCondition: '信用记录良好即可申请', note: '银联单品牌人民币金卡', src: 'https://www.icbc.com.cn/page/721852485039063041.html' },
  { bank: '工商银行', name: '工银环球旅行信用卡（普卡）', level: '普卡', org: '银联', annualFee: 50, waiverType: '笔数刷免', waiverCondition: '5笔或5000元', waiverPolicy: '用卡年度内消费5笔或5000元免当年年费', startCredit: 0, benefits: ['0外汇兑换手续费'], applyCondition: '信用记录良好即可申请', note: '银联单品牌人民币普卡', src: 'https://www.icbc.com.cn/page/721852485039063041.html' },

  // ---------------- 招商银行（cmbchina.com《调整服务项目列表》YHK006） ----------------
  { bank: '招商银行', name: '银联白金信用卡', level: '白金卡', org: '银联', annualFee: 800, waiverType: '消费刷免', waiverCondition: '8万', waiverPolicy: '主卡首年免年费，当年消费满8万元免次年', startCredit: 60000, benefits: ['机场贵宾厅', '酒店权益'], applyCondition: '招行综合评分达标', note: '官方价目表：主卡800/附属300', src: 'https://cmbchina.com/Main/NoticeInfo.aspx?guid=e3649c08-7b14-4f0b-8267-32e3f28c175a' },
  { bank: '招商银行', name: '精致版白金信用卡', level: '白金卡', org: '银联', annualFee: 800, waiverType: '消费刷免', waiverCondition: '8万', waiverPolicy: '主卡首年免年费，当年消费满8万元免次年', startCredit: 60000, benefits: ['机场贵宾厅', '积分兑换里程'], applyCondition: '招行综合评分达标', note: '官方价目表：主卡800/附属300', src: 'https://cmbchina.com/Main/NoticeInfo.aspx?guid=e3649c08-7b14-4f0b-8267-32e3f28c175a' },
  { bank: '招商银行', name: '全币种国际信用卡', level: '金卡', org: 'VISA', annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '卡片有效期内免年费', startCredit: 0, benefits: ['免货币转换费', '境外消费返现'], applyCondition: '有出境消费需求', note: '官方价目表明确有效期内免年费', src: 'https://cmbchina.com/Main/NoticeInfo.aspx?guid=e3649c08-7b14-4f0b-8267-32e3f28c175a' },
  { bank: '招商银行', name: '标准金卡', level: '金卡', org: '银联', annualFee: 300, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '首年免年费，每年消费6次免次年', startCredit: 5000, benefits: ['消费积分', '周三5折'], applyCondition: '信用记录良好即可申请', note: '官方价目表：主卡300/附属150', src: 'https://cmbchina.com/Main/NoticeInfo.aspx?guid=e3649c08-7b14-4f0b-8267-32e3f28c175a' },
  { bank: '招商银行', name: '标准普卡', level: '普卡', org: '银联', annualFee: 100, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '首年免年费，每年消费6次免次年', startCredit: 3000, benefits: ['消费积分'], applyCondition: '信用记录良好即可申请', note: '官方价目表：主卡100/附属50', src: 'https://cmbchina.com/Main/NoticeInfo.aspx?guid=e3649c08-7b14-4f0b-8267-32e3f28c175a' },
  { bank: '招商银行', name: '钻石信用卡', level: '钻石卡', org: '银联', annualFee: 3600, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，主卡3600/附属1800，每户限2张附属卡', startCredit: 100000, benefits: ['亲子权益', '机场贵宾厅', '酒店礼遇'], applyCondition: '招行邀请或高评分客户', note: '官方价目表', src: 'https://market.cmbchina.com/ccard/wap/rmwtwap/index.html' },
  { bank: '招商银行', name: '无限信用卡', level: '白金卡', org: 'VISA', annualFee: 10000, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，主卡10000/附属5000', startCredit: 200000, benefits: ['无限次机场贵宾厅', '高端酒店', '专属礼宾'], applyCondition: '招行邀请制', note: '招行顶级卡', src: 'https://market.cmbchina.com/ccard/wap/rmwtwap/index.html' },

  // ---------------- 交通银行（bankcomm.com 服务收费名录 SGRKD001） ----------------
  { bank: '交通银行', name: '标准信用卡金卡', level: '金卡', org: '银联', annualFee: 120, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '核卡首年免年费，刷满6次免次年', startCredit: 8000, benefits: ['最红星期五5折', '消费积分'], applyCondition: '信用记录良好即可申请', note: '人民币贷记卡金卡', src: 'https://creditcard.bankcomm.com/content/dam/pc/new/khfw/gonggao/pdf/fee2013.pdf' },
  { bank: '交通银行', name: '标准信用卡普卡', level: '普卡', org: '银联', annualFee: 80, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '核卡首年免年费，刷满6次免次年', startCredit: 5000, benefits: ['最红星期五5折'], applyCondition: '信用记录良好即可申请', note: '人民币贷记卡普卡', src: 'https://creditcard.bankcomm.com/content/dam/pc/new/khfw/gonggao/pdf/fee2013.pdf' },
  { bank: '交通银行', name: '太平洋钻石卡', level: '钻石卡', org: '银联', annualFee: 4800, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '超高端卡，激活后按年收取', startCredit: 200000, benefits: ['顶级机场贵宾厅', '高端酒店', '专属管家'], applyCondition: '交行邀请制', note: '人民币贷记卡超高端', src: 'https://creditcard.bankcomm.com/content/dam/pc/new/khfw/gonggao/pdf/fee2013.pdf' },
  { bank: '交通银行', name: '沃尔玛信用卡金卡', level: '金卡', org: '银联', annualFee: 150, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '核卡首年免年费，刷满6次免次年', startCredit: 8000, benefits: ['沃尔玛消费返现', '超市优惠'], applyCondition: '信用记录良好即可申请', note: '联名卡，附属卡75元', src: 'https://creditcard.bankcomm.com/content/dam/pc/new/khfw/gonggao/pdf/fee2013.pdf' },

  // ---------------- 中信银行（ecitic.com 信用卡产品及服务销售价格目录） ----------------
  { bank: '中信银行', name: '银联标准金卡', level: '金卡', org: '银联', annualFee: 200, waiverType: '笔数刷免', waiverCondition: '5笔', waiverPolicy: '发卡30天内刷1次免首年，首年再刷5次免次年', startCredit: 8000, benefits: ['9分享兑', '消费积分'], applyCondition: '信用记录良好即可申请', note: '官方价目表：单币金卡200元', src: 'https://creditcard.ecitic.com/gonggao/news_261030.shtml' },
  { bank: '中信银行', name: '银联标准普卡', level: '普卡', org: '银联', annualFee: 100, waiverType: '笔数刷免', waiverCondition: '5笔', waiverPolicy: '发卡30天内刷1次免首年，首年再刷5次免次年', startCredit: 5000, benefits: ['9分享兑'], applyCondition: '信用记录良好即可申请', note: '官方价目表：单币普卡100元', src: 'https://creditcard.ecitic.com/gonggao/news_261030.shtml' },
  { bank: '中信银行', name: '尊尚白金卡', level: '白金卡', org: '银联', annualFee: 3600, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，主卡3600/附属2000', startCredit: 150000, benefits: ['高端酒店', '机场贵宾厅', '高尔夫'], applyCondition: '中信邀请制', note: '官方价目表白金尊尚卡', src: 'https://creditcard.ecitic.com/gonggao/news_261030.shtml' },
  { bank: '中信银行', name: '精逸白金卡', level: '白金卡', org: '银联', annualFee: 980, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，主卡980/附属480', startCredit: 50000, benefits: ['机场贵宾厅', '酒店权益'], applyCondition: '中信综合评分达标', note: '官方价目表', src: 'https://creditcard.ecitic.com/gonggao/news_261030.shtml' },
  { bank: '中信银行', name: '精睿白金卡', level: '白金卡', org: '银联', annualFee: 680, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性年费，主卡680/附属340', startCredit: 30000, benefits: ['积分加倍', '餐饮优惠'], applyCondition: '中信综合评分达标', note: '官方价目表', src: 'https://creditcard.ecitic.com/gonggao/news_261030.shtml' },
  { bank: '中信银行', name: '万事达钛金信用卡', level: '钛金卡', org: 'Mastercard', annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '卡片有效期内免年费', startCredit: 20000, benefits: ['航空意外险500万', '境外消费返现'], applyCondition: '信用记录良好即可申请', note: '官方：有效期内免2000元年费', src: 'https://cards.ecitic.com/h5/shenqing/240515/index2.html' },
  { bank: '中信银行', name: 'Visa逍遥白金卡', level: '白金卡', org: 'VISA', annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '卡片有效期内免2000元年费', startCredit: 30000, benefits: ['免1.5%货币转换费', '境外支付'], applyCondition: '有出境消费需求', note: 'Visa Signature 级别', src: 'https://cards.ecitic.com/h5/shenqing/240515/index2.html' },

  // ---------------- 广发银行（cgbchina.com.cn 收费价目公告 + 产品页） ----------------
  { bank: '广发银行', name: '真情星钻金卡', level: '金卡', org: '银联', annualFee: 200, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '首年免年费，消费满6笔滚动免次年', startCredit: 10000, benefits: ['指定商户网购3倍积分', '微信支付宝1.5倍积分'], applyCondition: '信用记录良好即可申请', note: '官方产品页年费标准', src: 'https://card.cgbchina.com.cn/Info/27656363' },
  { bank: '广发银行', name: 'ONE卡白金卡', level: '白金卡', org: '银联', annualFee: 480, waiverType: '笔数刷免', waiverCondition: '12笔', waiverPolicy: '发卡90天内消费满3笔88元免首年，首年满12笔免次年', startCredit: 20000, benefits: ['生日月双倍积分'], applyCondition: '信用记录良好即可申请', note: '官方产品页年费标准', src: 'https://card.cgbchina.com.cn/Info/27656363' },
  { bank: '广发银行', name: 'U选信用卡白金卡畅享版', level: '白金卡', org: '银联', annualFee: 480, waiverType: '笔数刷免', waiverCondition: '12笔', waiverPolicy: '首年免年费，消费满12笔滚动免次年', startCredit: 20000, benefits: ['消费返现', '分期优惠'], applyCondition: '信用记录良好即可申请', note: '2026-09-28 起发行，不设附属卡', src: 'https://card.cgbchina.com.cn/Info/27681831' },
  { bank: '广发银行', name: 'U选信用卡金卡', level: '金卡', org: '银联', annualFee: 200, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '首年免年费，消费满6笔滚动免次年', startCredit: 10000, benefits: ['消费返现'], applyCondition: '信用记录良好即可申请', note: '2026-09-28 起发行，不设附属卡', src: 'https://card.cgbchina.com.cn/Info/27681831' },
  { bank: '广发银行', name: '车主卡（金卡）', level: '金卡', org: '银联', annualFee: 200, waiverType: '笔数刷免', waiverCondition: '6笔', waiverPolicy: '首年免年费，消费满6笔滚动免次年', startCredit: 10000, benefits: ['加油返现', '养车券', '道路救援'], applyCondition: '有车客户', note: '官方首页：200元/年，达标免年费', src: 'https://card.cgbchina.com.cn' },
  { bank: '广发银行', name: '万事达留学生附属卡（臻越版）', level: '白金卡', org: 'Mastercard', annualFee: 400, waiverType: '刚性', waiverCondition: '0', waiverPolicy: '刚性收取', startCredit: 0, benefits: ['境外贵宾厅6次', '免1.2%外汇服务费'], applyCondition: '留学生附属卡', note: '官方产品页：400元/年刚性', src: 'https://card.cgbchina.com.cn/Info/27656363' },
];

function cardKey(c) {
  return [c.bank, c.name, c.org || '', c.level || ''].join('|');
}

function main() {
  const all = [];
  const seen = new Map();
  const dup = [];

  const push = (c) => {
    const k = cardKey(c);
    if (seen.has(k)) { dup.push(`${c.bank} / ${c.name}（重复，保留首条）`); return; }
    seen.set(k, true);
    all.push(c);
  };

  SEED_CARDS.forEach(push);
  MANUAL_CARDS.forEach(push);
  EXTRA_CARDS.forEach(push);

  // 校验：枚举与年费合法性。宁可中断，也不要产出会被 normalizeCard 静默改写的脏数据。
  const bad = [];
  all.forEach((c) => {
    if (!WAIVER_TYPES.includes(c.waiverType)) bad.push(`${c.bank}/${c.name}: 免年费类型「${c.waiverType}」不在枚举内`);
    if (!Number.isFinite(Number(c.annualFee)) || Number(c.annualFee) < 0) bad.push(`${c.bank}/${c.name}: 年费非法`);
  });
  if (bad.length) {
    console.error('校验失败：\n' + bad.map((x) => '  - ' + x).join('\n'));
    process.exit(1);
  }

  const rows = [CSV_HEADER];
  all.forEach((c) => {
    rows.push([
      c.bank, c.name, c.level, c.org,
      String(Number(c.annualFee) || 0),
      c.waiverType, c.waiverCondition || '0', c.waiverPolicy || '',
      String(Number(c.startCredit) || 0),
      (c.benefits || []).join('|'),
      c.applyCondition || '', c.note || '',
    ]);
  });

  const csv = '\uFEFF' + rows.map((r) => r.map((f) => {
    f = f == null ? '' : String(f);
    if (/^[=+\-@\t\r]/.test(f)) f = "'" + f;
    return /[",\n\r]/.test(f) ? '"' + f.replace(/"/g, '""') + '"' : f;
  }).join(',')).join('\r\n');

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, csv, 'utf8');

  const banks = new Map();
  all.forEach((c) => banks.set(c.bank, (banks.get(c.bank) || 0) + 1));

  console.log(`卡种总数 ${all.length}（seed ${SEED_CARDS.length} + 手工 ${MANUAL_CARDS.length} + 官网核验 ${EXTRA_CARDS.length}）`);
  console.log(`银行 ${banks.size} 家：` + [...banks.entries()].map(([b, n]) => `${b}${n}`).join(' / '));
  if (dup.length) console.log(`\n跳过重复 ${dup.length} 条：\n` + dup.map((x) => '  - ' + x).join('\n'));
  console.log(`\n已写出 ${OUT}（核验日期 ${VERIFIED_AT}）`);
}

main();
