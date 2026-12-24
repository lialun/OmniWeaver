export type Principal =
  | {
      kind: 'system';
      actor: string;
    }
  | {
      kind: 'app';
      appId: string;
      library: boolean;
      ownedTables: ReadonlySet<string>;
      allowedApps: ReadonlySet<string>;
      allowedRecords: ReadonlySet<string>;
    }
  | {
      kind: 'record';
      recordId: string;
      hostApp: string;
      appId: string;
      allowedApps: ReadonlySet<string>;
      allowedRecords: ReadonlySet<string>;
    }
  | {
      kind: 'page';
      pageId: string;
      appId: string;
      allowedApps: ReadonlySet<string>;
      allowedRecords: ReadonlySet<string>;
    };

export class CapabilityError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function principalActorLabel(principal: Principal): string {
  switch (principal.kind) {
    case 'system':
      return principal.actor;
    case 'app':
      return `app:${principal.appId}`;
    case 'record':
      return `record:${principal.recordId}`;
    case 'page':
      return `page:${principal.pageId}`;
  }
}

export function assertCanAccessTable(principal: Principal, tableName: string): void {
  if (principal.kind === 'system') return;
  if (principal.kind === 'app') {
    if (principal.library) {
      throw new CapabilityError(
        'LIBRARY_STATELESS_VIOLATION',
        `纯工具库应用 ${principal.appId} (library: true) 严禁读写任何数据库表 (${tableName})。`,
      );
    }
    if (!principal.ownedTables.has(tableName)) {
      throw new CapabilityError(
        'TABLE_NOT_OWNED',
        `应用 ${principal.appId} 无权直接访问表 "${tableName}"（表归属单一所有者保护，请通过虚拟 import 调用表所属应用的公开能力）。`,
      );
    }
    return;
  }
  throw new CapabilityError(
    'TABLE_NOT_OWNED',
    `${principalActorLabel(principal)} 不能直接执行底层表 "${tableName}" 的 SQL，请通过虚拟 import 调用对应应用或 datasets 数据仓库。`,
  );
}

export function assertCanAccessSecret(principal: Principal, secretKey: string): void {
  if (principal.kind === 'system') return;
  if (principal.kind === 'app' || principal.kind === 'record') {
    if (principal.kind === 'app' && principal.library) {
      throw new CapabilityError(
        'LIBRARY_STATELESS_VIOLATION',
        `纯工具库应用 ${principal.appId} (library: true) 严禁访问 Vault 密钥。`,
      );
    }
    const colonPrefix = `${principal.appId}:`;
    const underscorePrefix = `${principal.appId}_`;
    if (secretKey.startsWith(colonPrefix) || secretKey.startsWith(underscorePrefix)) {
      return;
    }
    throw new CapabilityError(
      'SECRET_NAMESPACE_DENIED',
      `${principalActorLabel(principal)} 只能访问所属应用命名空间 (${colonPrefix}* 或 ${underscorePrefix}*) 的密钥，禁止越权访问 "${secretKey}"。`,
    );
  }
  throw new CapabilityError('SECRET_NAMESPACE_DENIED', `页面 ${principal.pageId} 无权直接读写 Vault 密钥。`);
}

export function assertCanPublishEvent(principal: Principal, eventType: string): {
  app: string;
  record: string | null;
} {
  const dot = eventType.indexOf('.');
  const ns = dot > 0 ? eventType.slice(0, dot) : '';
  if (!ns || !/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_.-]{0,96}$/.test(eventType)) {
    throw new CapabilityError(
      'EVENT_TYPE_INVALID',
      `事件类型 "${eventType}" 格式无效，必须采用 "<应用ID>.<事件名>" 格式（例如 ingest.item_collected）。`,
    );
  }
  if (principal.kind === 'system') {
    return { app: ns, record: null };
  }
  if (principal.kind === 'app') {
    if (principal.library) {
      throw new CapabilityError(
        'LIBRARY_STATELESS_VIOLATION',
        `纯工具库应用 ${principal.appId} (library: true) 严禁发布事件。`,
      );
    }
    if (ns !== principal.appId) {
      throw new CapabilityError(
        'EVENT_NAMESPACE_DENIED',
        `应用 ${principal.appId} 只能发布自身命名空间 (${principal.appId}.*) 的事件，不能发布 "${eventType}"。`,
      );
    }
    return { app: principal.appId, record: null };
  }
  if (principal.kind === 'record') {
    if (ns !== principal.hostApp) {
      throw new CapabilityError(
        'EVENT_NAMESPACE_DENIED',
        `配置记录 ${principal.recordId} 只能发布宿主应用命名空间 (${principal.hostApp}.*) 的事件，不能发布 "${eventType}"。`,
      );
    }
    return { app: principal.hostApp, record: principal.recordId };
  }
  throw new CapabilityError('EVENT_NAMESPACE_DENIED', `页面 ${principal.pageId} 无权直接向后端总线发布事件。`);
}

export function resolveFileOwner(principal: Principal): { appId: string } {
  if (principal.kind === 'app') {
    if (principal.library) {
      throw new CapabilityError(
        'LIBRARY_STATELESS_VIOLATION',
        `纯工具库应用 ${principal.appId} (library: true) 严禁直接读写文件系统。`,
      );
    }
    return { appId: principal.appId };
  }
  if (principal.kind === 'record' || principal.kind === 'page') {
    return { appId: principal.appId };
  }
  throw new CapabilityError('FILE_OWNER_REQUIRED', '当前系统上下文未绑定具体应用文件目录。');
}

export function assertCanInvokeApp(principal: Principal, targetAppId: string): void {
  if (principal.kind === 'system') return;
  if (principal.kind === 'app' && principal.appId === targetAppId) return;
  if (principal.allowedApps.has(targetAppId)) return;
  throw new CapabilityError(
    'DEPENDENCY_NOT_DECLARED',
    `${principalActorLabel(principal)} 未通过虚拟 import 建立对应用 "${targetAppId}" 的依赖，调用被微内核拦截。`,
  );
}

export function assertCanUseRecord(principal: Principal, targetRecordId: string): void {
  if (principal.kind === 'system') return;
  if (principal.kind === 'record' && principal.recordId === targetRecordId) return;
  if (principal.allowedRecords.has(targetRecordId)) return;
  throw new CapabilityError(
    'RECORD_DEPENDENCY_NOT_DECLARED',
    `${principalActorLabel(principal)} 未通过虚拟 import (@omniweaver/records/...) 引用配置 "${targetRecordId}"，调用被微内核拦截。`,
  );
}
