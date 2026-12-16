import {binding} from './bindings/grants.ts';
import { z } from 'zod';
import type { methodFiles, Scene } from '../ai/guidance.ts';

// Only trusted host integrations belong here. Instance workflows, tables and
// biz_ services are installed as data and need no entry in this registry.
type Binding = {
  storage: string[];
  routes: RegExp;
  views: string[];
  methods: (keyof typeof methodFiles)[];
  scenes: Scene[];
};
export const native = {
  models: {
    storage: [],
    routes: /^\/api\/settings\/llm(\/|$)/,
    views: ['settings.models'],
    methods: ['method-model-adapters'],
    scenes: [],
  },
  chat: {
    storage: [],
    routes: /^\/api\/(?:agent\/chat|(?:agent\/)?conversations)(\/|$)/,
    views: ['chat.workspace'],
    methods: [],
    scenes: ['chat'],
  },
  workflows: {
    storage: [],
    routes: /^\/api\/tasks\/validate$/,
    views: ['workflow.editor'],
    methods: ['method-business-services'],
    scenes: [],
  },
  collection: {
    storage: [
      'sources',
      'source_schedule_group',
      'source_last_poll_started_at',
      'items',
      'item_exclusions',
      'retention',
      'secrets',
      'collection_changes',
      'collection_runs',
      'collection_change_clock',
      'collection_priority_receipts',
      'platform_adapters',
    ],
    routes:
      /^\/api\/(sources(?!\/[^/]+\/repairs?$)|items|runs|storage|platform-adapters|templates|collector|overview)(\/|$)/,
    views: ['source.list', 'settings.storage'],
    methods: [
      'method-add-source',
      'method-source-sdk',
      'method-background-authoring',
    ],
    scenes: ['research-collector-review'],
  },
  report: {
    storage: ['report_endpoints', 'report_receipts', 'report_deliveries'],
    routes: /^\/report\/|^\/api\/report-/,
    views: ['settings.report'],
    methods: ['method-report-ingestion'],
    scenes: [],
  },
  repair: {
    storage: ['repair_report'],
    routes: /^\/api\/(?:repairs\/|sources\/[^/]+\/repairs?$)/,
    views: [
      'source.repair',
      'source.repair-history',
      'chat.repairs',
      'settings.repair',
    ],
    methods: ['method-repair-source', 'method-repair-diagnosis'],
    scenes: ['repair'],
  },
  translation: {
    storage: ['item_translations'],
    routes: /^\/api\/settings\/translation$/,
    views: ['settings.translation'],
    methods: ['method-article-translation'],
    scenes: [],
  },
  research: {
    storage: [
      'research_tasks',
      'research_revision',
      'research_candidates',
      'research_runs',
    ],
    routes: /^\/api\/research\//,
    views: ['research.list'],
    methods: ['method-topic-research', 'method-research-pass'],
    scenes: [
      'research',
      'research-assessment',
      'research-authoring',
      'research-channel-review',
      'research-content-review',
      'research-guidance',
      'research-plan',
      'research-progress',
      'research-topic-plan',
    ],
  },
  topics: {
    storage: ['topics', 'topic_tasks', 'topic_research_tasks'],
    routes: /^\/api\/topics(\/|$)/,
    views: ['topic.directory'],
    methods: [],
    scenes: ['topic'],
  },
  accounts: {
    storage: ['auth_drivers', 'auth_connections', 'auth_sites'],
    routes: /^\/api\/auth\//,
    views: ['settings.accounts'],
    methods: ['method-source-auth'],
    scenes: [],
  },
} satisfies Record<string, Binding>;

export type ApplicationId = keyof typeof native;
export const applicationId = z.enum(Object.keys(native) as ApplicationId[]);
function owners(key: 'views' | 'methods' | 'scenes') {
  const result: Record<string, ApplicationId> = Object.create(null);
  for (const id of applicationId.options) {
    for (const name of native[id][key]) {
      if (result[name]) throw Error('DUPLICATE_APPLICATION_SLOT: ' + name);
      result[name] = id;
    }
  }
  return result;
}
export const viewOwners = owners('views');
export const methodOwners: Partial<
  Record<keyof typeof methodFiles, ApplicationId>
> = owners('methods');
const sceneOwners = owners('scenes');
export function promptOwner(name: Scene | 'base'): ApplicationId | undefined {
  if (name.startsWith('chat-')) return applicationId.parse(name.slice(5));
  return sceneOwners[name];
}
export function toolOwner(name: string) {
  const owner=binding(name)?.id;
  if(owner)return owner;
  const prefix=name.split('__',1)[0];
  return name.includes('__') && Object.hasOwn(native,prefix)?prefix as ApplicationId:undefined;
}
export function routeOwner(path: string) {
  return applicationId.options.find((id) => native[id].routes.test(path));
}

export function storageReadiness(schema: Record<string, unknown>) {
  const optional = new Set(Object.values(native).flatMap((app) => app.storage));
  for (const [name, value] of Object.entries(schema))
    if (!value && !optional.has(name))
      throw Error(
        'DATABASE_SCHEMA_MISSING: missing ' +
          name +
          '; apply apps/server/schema.sql with `npm run db:schema`',
      );
  return (id: ApplicationId) =>
    native[id].storage.every((name) => Boolean(schema[name]));
}
