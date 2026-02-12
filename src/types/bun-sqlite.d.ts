declare module 'bun:sqlite' {
  export interface DatabaseOptions {
    create?: boolean;
    readonly?: boolean;
  }

  export interface Statement {
    run(...params: any[]): unknown;
    get(...params: any[]): unknown;
    all(...params: any[]): unknown[];
  }

  export class Database {
    constructor(filename: string, options?: DatabaseOptions);
    exec(sql: string): void;
    prepare(sql: string): Statement;
    close(): void;
  }
}

