export interface LocaleMeta {
  code: string;
  name: string;
  nativeName: string;
  dir?: 'ltr' | 'rtl';
}

export interface LocalePack {
  $meta: LocaleMeta;
  messages: Record<string, string>;
}

export type LocaleSource = 'bundled' | 'd1' | 'kv';

export interface LanguageEntry {
  meta: LocaleMeta;
  messages: Record<string, string>;
  sources: LocaleSource[];
}
