/*
 * Copyright (c) 2026 Robert Bosch Manufacturing Solutions GmbH
 *
 * See the AUTHORS file(s) distributed with this work for additional
 * information regarding authorship.
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * SPDX-License-Identifier: MPL-2.0
 */

import type {RequestClient} from './aspectValidation';
import type {ExtensionLogger} from './outputChannel';

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const STABLE_WINDOW_MS = 180_000;

export interface DisposableLike {
    dispose(): void;
}

export interface ServerExitEvent {
    pid?: number;
    code: number | null;
    signal: NodeJS.Signals | null;
    expected: boolean;
}

export interface ManagedLanguageServer {
    readonly pid?: number;
    start(): Promise<void>;
    stop(): Promise<void>;
    getStreams(): {reader: NodeJS.ReadableStream; writer: NodeJS.WritableStream};
    onExit(listener: (event: ServerExitEvent) => void): DisposableLike;
}

export interface ManagedLanguageClient extends RequestClient {
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    onUnexpectedClose(listener: () => void): DisposableLike;
}

export interface SupervisorClock {
    now(): number;
    setTimeout(callback: () => void, delayMs: number): DisposableLike;
}

export type TerminalAction = 'restart' | 'output' | 'settings' | undefined;

export interface LanguageServicesSupervisorOptions {
    useEmbeddedServer(): boolean;
    createServer(): ManagedLanguageServer;
    createClient(server?: ManagedLanguageServer): ManagedLanguageClient;
    setRequestClient(client: RequestClient, generation: number): void;
    unavailableClient(): RequestClient;
    notifyTerminal(): Promise<TerminalAction>;
    showOutput(): void;
    showSettings(): void;
    logger: ExtensionLogger;
    clock?: SupervisorClock;
}

type Candidate = {
    generation: number;
    server?: ManagedLanguageServer;
    client?: ManagedLanguageClient;
    subscriptions: DisposableLike[];
};

type FailureSource = 'process' | 'client';

// A process exit or connection loss before the candidate is running is recorded in `failure` and fails the start attempt.
type StartingState = {kind: 'starting'; candidate: Candidate; failure?: FailureSource};

// The supervisor is in exactly one state at a time. A timer lives in the state that owns it, so leaving the state cancels it.
type SupervisorState =
    // No candidate is published; queued work (cleanup, start) may still be pending.
    | {kind: 'idle'}
    | StartingState
    // The candidate's client is published; the timer resets the retry budget after the stable window.
    | {kind: 'running'; candidate: Candidate; stableTimer: DisposableLike}
    // Waiting for the next automatic start attempt.
    | {kind: 'backoff'; retryTimer: DisposableLike}
    // The automatic attempts are used up and the user was notified; only an explicit restart leaves this state.
    | {kind: 'exhausted'}
    | {kind: 'disposed'};

const systemClock: SupervisorClock = {
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        return {dispose: () => clearTimeout(handle)};
    },
};

export class LanguageServicesSupervisor {
    private readonly clock: SupervisorClock;
    // Runs starts and cleanups one after another.
    private chain: Promise<void> = Promise.resolve();
    // Identifies the current start cycle; queued work and callbacks of an older generation are stale.
    private generation = 0;
    // Automatic start attempts since the last explicit restart or stable window.
    private automaticAttempt = 0;
    private state: SupervisorState = {kind: 'idle'};

    constructor(private readonly options: LanguageServicesSupervisorOptions) {
        this.clock = options.clock ?? systemClock;
    }

    start(reason: string): Promise<void> {
        return this.restart(reason);
    }

    restart(reason: string): Promise<void> {
        if (this.state.kind === 'disposed') {
            return Promise.resolve();
        }

        const previous = this.transition({kind: 'idle'});
        this.automaticAttempt = 0;
        const generation = ++this.generation;
        this.publishUnavailable(generation);
        this.log('explicit-restart', {reason: this.reasonCategory(reason), generation});
        return this.enqueue(async () => {
            await this.cleanupCandidate(previous, 'explicit-restart');
            await this.startCandidate(generation, 'explicit');
        });
    }

    async dispose(): Promise<void> {
        if (this.state.kind === 'disposed') {
            return this.chain;
        }
        const previous = this.transition({kind: 'disposed'});
        const generation = ++this.generation;
        this.publishUnavailable(generation);
        await this.enqueue(() => this.cleanupCandidate(previous, 'dispose'));
    }

    private enqueue(operation: () => Promise<void>): Promise<void> {
        this.chain = this.chain.then(operation, operation).catch(error => {
            this.options.logger.error(`[language-services] operation-failed error=${this.message(error)}`);
        });
        return this.chain;
    }

    private async startCandidate(generation: number, phase: 'explicit' | 'automatic'): Promise<void> {
        if (!this.isCurrent(generation)) {
            this.log('stale-start-rejected', {generation, phase});
            return;
        }

        const candidate: Candidate = {generation, subscriptions: []};
        const startedAt = this.clock.now();
        const starting: StartingState = {kind: 'starting', candidate};
        this.transition(starting);
        const throwIfStartupFailed = () => {
            if (starting.failure) {
                throw new Error(`unexpected ${starting.failure} failure during start-up`);
            }
        };
        try {
            if (this.options.useEmbeddedServer()) {
                candidate.server = this.options.createServer();
                candidate.subscriptions.push(candidate.server.onExit(event => this.onServerExit(generation, event)));
                await candidate.server.start();
                throwIfStartupFailed();
                if (!this.isCurrent(generation)) {
                    await this.cleanupCandidate(candidate, 'stale-after-server-start');
                    return;
                }
            }

            candidate.client = this.options.createClient(candidate.server);
            candidate.subscriptions.push(candidate.client.onUnexpectedClose(() => this.onClientClose(generation)));
            await candidate.client.connect();
            throwIfStartupFailed();
            if (!this.isCurrent(generation)) {
                await this.cleanupCandidate(candidate, 'stale-after-client-connect');
                return;
            }

            this.transition({kind: 'running', candidate, stableTimer: this.startStableTimer(candidate)});
            this.options.setRequestClient(candidate.client, generation);
            this.log('running', {
                generation,
                phase,
                attempt: this.automaticAttempt,
                pid: candidate.server?.pid,
                recoveryDurationMs: this.clock.now() - startedAt,
            });
        } catch (error) {
            this.log('candidate-failed', {
                generation,
                phase,
                attempt: this.automaticAttempt,
                error: this.message(error),
            });
            await this.cleanupCandidate(candidate, 'candidate-failed');
            if (this.isCurrent(generation)) {
                this.scheduleNextAttempt();
            }
        } finally {
            if (this.state === starting) {
                this.transition({kind: 'idle'});
            }
        }
    }

    private onServerExit(generation: number, event: ServerExitEvent): void {
        if (event.expected) {
            this.log('expected-process-exit', {generation, pid: event.pid, code: event.code, signal: event.signal});
            return;
        }
        this.handleUnexpectedFailure(generation, 'process', {
            pid: event.pid,
            code: event.code,
            signal: event.signal,
        });
    }

    private onClientClose(generation: number): void {
        this.handleUnexpectedFailure(generation, 'client', {});
    }

    private handleUnexpectedFailure(generation: number, source: FailureSource, details: Record<string, unknown>): void {
        const state = this.state;
        if (this.isCurrent(generation) && state.kind === 'starting' && state.candidate.generation === generation) {
            this.log('startup-failure', {generation, source, ...details});
            state.failure ??= source;
            return;
        }
        if (!this.isCurrent(generation) || state.kind !== 'running' || state.candidate.generation !== generation) {
            this.log('stale-failure-rejected', {generation, source, ...details});
            return;
        }

        const failed = this.transition({kind: 'idle'});
        const recoveryGeneration = ++this.generation;
        this.publishUnavailable(recoveryGeneration);
        this.log('unexpected-failure', {generation, recoveryGeneration, source, ...details});
        void this.enqueue(async () => {
            await this.cleanupCandidate(failed, `unexpected-${source}`);
            if (this.isCurrent(recoveryGeneration)) {
                this.scheduleNextAttempt(recoveryGeneration);
            }
        });
    }

    private scheduleNextAttempt(existingGeneration?: number): void {
        if (this.state.kind === 'disposed') {
            return;
        }
        if (this.automaticAttempt >= RETRY_DELAYS_MS.length) {
            void this.terminalize();
            return;
        }

        const attempt = ++this.automaticAttempt;
        const delayMs = RETRY_DELAYS_MS[attempt - 1];
        const generation = existingGeneration ?? ++this.generation;
        if (existingGeneration === undefined) {
            this.publishUnavailable(generation);
        }
        this.log('retry-scheduled', {generation, attempt, delayMs});
        const backoff: SupervisorState = {
            kind: 'backoff',
            retryTimer: this.clock.setTimeout(() => {
                if (this.state !== backoff) {
                    this.log('stale-retry-rejected', {generation, attempt});
                    return;
                }
                this.transition({kind: 'idle'});
                void this.enqueue(() => this.startCandidate(generation, 'automatic'));
            }, delayMs),
        };
        this.transition(backoff);
    }

    // Resets the retry budget once the candidate has been running for the stable window.
    private startStableTimer(candidate: Candidate): DisposableLike {
        return this.clock.setTimeout(() => {
            if (this.state.kind !== 'running' || this.state.candidate !== candidate) {
                this.log('stale-stability-reset-rejected', {generation: candidate.generation});
                return;
            }
            this.automaticAttempt = 0;
            this.log('stability-budget-reset', {generation: candidate.generation, stableMs: STABLE_WINDOW_MS});
        }, STABLE_WINDOW_MS);
    }

    private async terminalize(): Promise<void> {
        if (this.state.kind === 'disposed' || this.state.kind === 'exhausted') {
            return;
        }
        this.transition({kind: 'exhausted'});
        this.log('terminal-exhaustion', {generation: this.generation, attempts: this.automaticAttempt});
        const action = await this.options.notifyTerminal();
        if (action === 'restart') {
            await this.restart('terminal notification: Restart Now');
        } else if (action === 'output') {
            this.options.showOutput();
        } else if (action === 'settings') {
            this.options.showSettings();
        }
    }

    private async cleanupCandidate(candidate: Candidate | undefined, reason: string): Promise<void> {
        if (!candidate) {
            return;
        }
        const results = await Promise.allSettled([
            candidate.client?.disconnect() ?? Promise.resolve(),
            candidate.server?.stop() ?? Promise.resolve(),
        ]);
        candidate.subscriptions.forEach(subscription => subscription.dispose());
        this.log('cleanup', {
            generation: candidate.generation,
            reason,
            client: results[0].status,
            server: results[1].status,
        });
    }

    private publishUnavailable(generation: number): void {
        this.options.setRequestClient(this.options.unavailableClient(), generation);
    }

    private isCurrent(generation: number): boolean {
        return this.state.kind !== 'disposed' && this.generation === generation;
    }

    // The only place that changes the state. Cancels the timer of the state being left and returns its running candidate,
    // which the caller must clean up.
    private transition(next: SupervisorState): Candidate | undefined {
        const previous = this.state;
        this.state = next;
        if (previous.kind === 'running') {
            previous.stableTimer.dispose();
            return previous.candidate;
        }
        if (previous.kind === 'backoff') {
            previous.retryTimer.dispose();
        }
        return undefined;
    }

    private log(event: string, fields: Record<string, unknown>): void {
        const values = Object.entries(fields)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(' ');
        this.options.logger.info(`[language-services] event=${event}${values ? ` ${values}` : ''}`);
    }

    private message(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    private reasonCategory(reason: string): string {
        if (reason === 'extension activation') {
            return 'activation';
        }
        if (reason === 'Manual restart command') {
            return 'manual';
        }
        if (reason === 'Configuration change detected') {
            return 'configuration';
        }
        if (reason.startsWith('terminal notification:')) {
            return 'terminal-action';
        }
        return 'executable-change';
    }
}

export const languageServicesRetryDelays = RETRY_DELAYS_MS;
export const languageServicesStableWindowMs = STABLE_WINDOW_MS;
