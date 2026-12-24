export declare const ADMIN_CSP: string;
export declare const INFO_CSP: string;
export declare const THEME_SCRIPT: string;
export declare const WEB_HEADERS: Readonly<Record<string, string>>;
export declare function storageOrigin(value: string): string;
export declare function webCsp(options?: { storage?: string; dev?: boolean; https?: boolean }): string;
