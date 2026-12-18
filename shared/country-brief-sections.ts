export const BRIEF_TOPICS = {
  overview: '概览',
  all: '全部板块',
  resilience: '韧性',
  security: '安全',
  economy: '经济与贸易',
  resources: '资源与基础设施',
  society: '社会',
  sources: '数据源',
} as const;

export type BriefTopic = keyof typeof BRIEF_TOPICS;
export type BriefSectionState = 'loading' | 'ready' | 'unavailable' | 'locked';

export const BRIEF_SECTIONS = {
  assessment: ['overview', 'sources'],
  facts: ['overview', 'society'],
  factors: ['overview', 'resilience'],
  demographics: ['society', 'resilience'],
  food: ['resources', 'resilience'],
  energy: ['resources', 'resilience'],
  maritime: ['resources', 'economy'],
  trade: ['economy'],
  commodities: ['resources', 'economy'],
  scenario: ['economy'],
  products: ['economy'],
  debt: ['economy'],
  sanctions: ['security'],
  flows: ['economy'],
  tariffs: ['economy'],
  signals: ['security'],
  timeline: ['security'],
  history: ['overview', 'security', 'resilience'],
  intelMemory: ['overview', 'security'],
  news: ['overview', 'security', 'sources'],
  military: ['security'],
  infrastructure: ['resources', 'security'],
  economic: ['economy'],
  activity: ['economy'],
  housing: ['economy'],
  markets: ['economy'],
  china: ['overview', 'economy', 'security'],
} as const satisfies Record<string, readonly BriefTopic[]>;

export type BriefSectionId = keyof typeof BRIEF_SECTIONS;
