/**
 * core/storageKeys.ts —— localStorage 键单一真源登记与键名校验（T-53 / A-06）
 *
 * 导出与 shared/storageKeys.ts 同一个冻结对象 STORAGE_KEYS（零复制、零漂移），
 * 并提供 isKnownStorageKey / assertUniqueStorageKeys 供业务与门禁校验。
 *
 * 纪律：键名逐字沿用历史值，禁止改名；禁止把 sessionStorage 键、可用性探针临时键
 * 或动态分片后缀混入登记。模块加载时即自检唯一性，重复键立即抛错。
 */
import {
  STORAGE_KEYS, STORAGE_KEY_VALUES,
  type StorageKeyName, type StorageKeyValue
} from '../shared/storageKeys.ts';

export { STORAGE_KEYS, STORAGE_KEY_VALUES, type StorageKeyName, type StorageKeyValue };

const KNOWN_KEYS: ReadonlySet<string> = new Set(STORAGE_KEY_VALUES);

/** 判断某个 localStorage 键是否属于已登记的业务键（不接受动态分片或探针键） */
export function isKnownStorageKey(key: string): boolean {
  return KNOWN_KEYS.has(key);
}

/** 断言登记的键名互不重复；传入自定义映射时同样适用（供门禁注入式负样本复用） */
export function assertUniqueStorageKeys(keys: Record<string, string> = STORAGE_KEYS): void {
  const seen = new Map<string, string>();
  for (const [name, value] of Object.entries(keys)) {
    const prev = seen.get(value);
    if (prev !== undefined) {
      throw new Error(`重复 localStorage 键名：${name} 与 ${prev} 同为 ${value}`);
    }
    seen.set(value, name);
  }
}

assertUniqueStorageKeys();
