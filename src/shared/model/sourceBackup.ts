import { tr } from "../i18n";
import {
  groupIdsOf,
  saveSourceGroup,
  SOURCE_ALIAS_LIMIT,
  SOURCE_GROUP_NAME_LIMIT,
  SOURCE_NOTE_LIMIT,
  updateOrganizationEntry,
  type SourceGroup,
  type SourceOrganization,
  type SourceOrganizationEntry,
} from "./sourceOrganization";

/**
 * 源与分组备份文件格式：与现有 bundle 导入兼容的 JSON
 * （`bundleVersion` + `sources` 为全部已安装源包），另附 `hghubxBackup`
 * 段保存自定义分组、每个源的分组归属/置顶/别名/备注与当前激活源。
 * 旧版本 app 也能导入其中的源（多余字段被忽略），只是不会恢复分组。
 * 备份不含 Cookie、账号凭据、观看历史与 app 设置。
 */
export type SourceBackupMeta = {
  version: 1;
  exportedAt: number;
  activeSourceId: string | null;
  groups: SourceGroup[];
  entries: Record<string, SourceOrganizationEntry>;
};

export type ParsedSourceBackup = {
  meta: SourceBackupMeta;
  /** 备份内源包的 id（按文件顺序去重）。 */
  sourceIds: string[];
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const groupKey = (name: string) => name.normalize("NFKC").toLowerCase();

function invalid(): never {
  throw new Error(tr("source.backupInvalid"));
}

/** 导出时把本地组织数据序列化为备份段；entries 只保留仍已安装的源。 */
export function buildSourceBackupMeta(
  organization: SourceOrganization,
  installedIds: readonly string[],
  activeSourceId: string | null,
): SourceBackupMeta {
  const installed = new Set(installedIds);
  const entries: Record<string, SourceOrganizationEntry> = {};
  for (const [id, entry] of organization.entries) {
    if (!installed.has(id)) continue;
    const ids = groupIdsOf(entry);
    entries[id] = {
      pinned: entry.pinned,
      archived: entry.archived,
      alias: entry.alias,
      note: entry.note,
      groupId: ids[0] ?? null,
      // 与 sourceOrganization 落盘一致：多分组才写 groupIds，单分组由 groupId 承载。
      ...(ids.length > 1 ? { groupIds: [...ids] } : {}),
    };
  }
  return {
    version: 1,
    exportedAt: Date.now(),
    activeSourceId,
    groups: organization.groups.map((group) => ({ id: group.id, name: group.name })),
    entries,
  };
}

/**
 * 解析备份文本。不是备份（无 hghubxBackup 标记）返回 null，交回普通导入；
 * 带标记但结构非法则抛错，整体拒绝、不做部分应用。
 */
export function parseSourceBackup(raw: string): ParsedSourceBackup | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"hghubxBackup"')) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return invalid();
  }
  if (!isRecord(value) || !("hghubxBackup" in value)) return null;
  if (value.bundleVersion !== 1 || !Array.isArray(value.sources)) invalid();
  const meta = value.hghubxBackup;
  if (!isRecord(meta) || meta.version !== 1 || !Array.isArray(meta.groups) || !isRecord(meta.entries)) invalid();
  if (!(meta.activeSourceId === null || typeof meta.activeSourceId === "string")) invalid();
  if (typeof meta.exportedAt !== "number" || !Number.isFinite(meta.exportedAt)) invalid();

  const groups: SourceGroup[] = [];
  const knownGroupIds = new Set<string>();
  const groupNames = new Set<string>();
  for (const group of meta.groups as unknown[]) {
    if (!isRecord(group) || typeof group.id !== "string" || !/^group-[0-9a-f]{16}$/.test(group.id)
      || knownGroupIds.has(group.id) || typeof group.name !== "string" || !group.name.trim()
      || group.name.length > SOURCE_GROUP_NAME_LIMIT || groupNames.has(groupKey(group.name))) {
      invalid();
    }
    knownGroupIds.add(group.id);
    groupNames.add(groupKey(group.name));
    groups.push({ id: group.id, name: group.name });
  }

  const entries: Record<string, SourceOrganizationEntry> = {};
  for (const [id, entry] of Object.entries(meta.entries)) {
    // groupIds 缺失为旧备份（单分组由 groupId 承载）；出现时须与
    // sourceOrganization 的 validMembership 同规：首项即 groupId、
    // 全部为已知分组且不重复。
    const membership = isRecord(entry) ? entry.groupIds : undefined;
    const validMembership = membership === undefined || (Array.isArray(membership)
      && membership.length <= knownGroupIds.size
      && (membership[0] ?? null) === (isRecord(entry) ? entry.groupId : undefined)
      && membership.every((groupId) => typeof groupId === "string" && knownGroupIds.has(groupId))
      && new Set(membership).size === membership.length);
    if (!id || !isRecord(entry) || typeof entry.pinned !== "boolean"
      || !(entry.archived === undefined || typeof entry.archived === "boolean")
      || typeof entry.alias !== "string" || entry.alias.length > SOURCE_ALIAS_LIMIT
      || typeof entry.note !== "string" || entry.note.length > SOURCE_NOTE_LIMIT
      || !(entry.groupId === null || (typeof entry.groupId === "string" && knownGroupIds.has(entry.groupId)))
      || !validMembership) {
      invalid();
    }
    entries[id] = {
      pinned: entry.pinned,
      archived: entry.archived === true,
      alias: entry.alias,
      note: entry.note,
      groupId: entry.groupId as string | null,
      ...(Array.isArray(membership) && membership.length > 1
        ? { groupIds: [...membership] as string[] }
        : {}),
    };
  }

  const sourceIds: string[] = [];
  const seen = new Set<string>();
  for (const source of value.sources as unknown[]) {
    const manifest = isRecord(source) ? source.manifest : null;
    const id = isRecord(manifest) && typeof manifest.id === "string" ? manifest.id : "";
    if (id && !seen.has(id)) {
      seen.add(id);
      sourceIds.push(id);
    }
  }

  return {
    meta: {
      version: 1,
      exportedAt: meta.exportedAt,
      activeSourceId: meta.activeSourceId as string | null,
      groups,
      entries,
    },
    sourceIds,
  };
}

/**
 * 把备份的分组与条目合并进现有组织数据：分组按名称合并（同名复用、
 * 缺失新建，不删除现有分组）；条目只应用于 applicableIds（导入成功或
 * 已安装）的源，备份值覆盖置顶/别名/备注/分组，未涉及的源不动。
 */
export function mergeSourceBackupOrganization(
  state: SourceOrganization,
  meta: SourceBackupMeta,
  applicableIds: ReadonlySet<string>,
): SourceOrganization {
  let next = state;
  const mappedGroupIds = new Map<string, string>();
  for (const group of meta.groups) {
    const existing = next.groups.find((g) => groupKey(g.name) === groupKey(group.name));
    if (existing) {
      mappedGroupIds.set(group.id, existing.id);
    } else if (!next.groups.some((g) => g.id === group.id)) {
      // 备份组 id 未被占用时保留原 id，条目引用无需改写语义。
      next = { ...next, groups: [...next.groups, { id: group.id, name: group.name }] };
      mappedGroupIds.set(group.id, group.id);
    } else {
      next = saveSourceGroup(next, null, group.name);
      mappedGroupIds.set(group.id, next.groups[next.groups.length - 1].id);
    }
  }
  for (const [id, entry] of Object.entries(meta.entries)) {
    if (!applicableIds.has(id)) continue;
    next = updateOrganizationEntry(next, id, {
      pinned: entry.pinned,
      archived: entry.archived,
      alias: entry.alias,
      note: entry.note,
      // 显式 groupIds（含空数组）全量替换成员关系；旧备份经 groupIdsOf
      // 退化为 [groupId] / []，同样覆盖现有多分组，不留残余归属。
      groupIds: groupIdsOf(entry).flatMap((groupId) => {
        const mapped = mappedGroupIds.get(groupId);
        return mapped ? [mapped] : [];
      }),
    });
  }
  return next;
}
