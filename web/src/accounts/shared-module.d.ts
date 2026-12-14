declare module '*/util/gmail.js' {
  export function sameGoogleAccount(a: string, b: string): boolean;
}

declare module '*/util/day.js' {
  export function dayStartMs(dayKey: string): number;
  export function dayKeyOffset(days: number, baseTs: number): string;
}
