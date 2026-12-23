import { Injectable } from '@nestjs/common';

/**
 * How many requests this process is answering right now (counted in app.ts). On the website's server functions that is
 * one at a time; `next start` and the tests answer many side by side. Each may use one database connection (D-67).
 */
@Injectable()
export class RunningRequests {
  private running = 0;

  get count(): number {
    return this.running;
  }

  started(): void {
    this.running += 1;
  }

  ended(): void {
    this.running = Math.max(0, this.running - 1);
  }
}
