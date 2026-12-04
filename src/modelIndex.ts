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

import * as vscode from 'vscode';
import type {RequestClient} from './aspectValidation';
import type {ExtensionLogger} from './outputChannel';

export const REBUILD_MODEL_INDEX_REQUEST = 'turtle/index/rebuild';
export const REBUILD_MODEL_INDEX_COMMAND = 'semantic-models.rebuildModelIndex';
const STATUS_MESSAGE_TIMEOUT_MS = 5000;

export type RebuildModelIndexResult = {
    workspaceFiles: number;
    externalFiles: number;
};

export interface ModelIndexWindow {
    showErrorMessage(message: string): Thenable<unknown>;
    setStatusBarMessage(text: string, hideAfterTimeout: number): vscode.Disposable;
}

/**
 * Triggers a rebuild of the language server's model index, which clears the index cache and re-indexes all model files.
 * Progress is reported by the language server via LSP work done progress (shown in the status bar), so this controller
 * only reports the outcome.
 */
export class ModelIndexController {
    private client: RequestClient;
    private running: Promise<RebuildModelIndexResult | undefined> | undefined;

    constructor(
        client: RequestClient,
        private readonly window: ModelIndexWindow,
        private readonly outputChannel: ExtensionLogger,
    ) {
        this.client = client;
    }

    setClient(client: RequestClient): void {
        this.client = client;
    }

    register(context: vscode.ExtensionContext): void {
        context.subscriptions.push(vscode.commands.registerCommand(REBUILD_MODEL_INDEX_COMMAND, () => this.rebuildIndex()));
    }

    rebuildIndex(): Promise<RebuildModelIndexResult | undefined> {
        if (!this.running) {
            this.running = this.runRebuild().finally(() => (this.running = undefined));
        }
        return this.running;
    }

    private async runRebuild(): Promise<RebuildModelIndexResult | undefined> {
        this.outputChannel.info('[model-index] Rebuilding model index.');
        try {
            const result = await this.client.sendRequest<RebuildModelIndexResult>(REBUILD_MODEL_INDEX_REQUEST);
            const summary = `Model index rebuilt: ${result.workspaceFiles} workspace and ${result.externalFiles} external model files.`;
            this.outputChannel.info(`[model-index] ${summary}`);
            this.window.setStatusBarMessage(`$(check) ${summary}`, STATUS_MESSAGE_TIMEOUT_MS);
            return result;
        } catch (error) {
            const summary = this.toFailureMessage(error);
            this.outputChannel.error(`[model-index] ${summary}`);
            await this.window.showErrorMessage(summary);
            return undefined;
        }
    }

    private toFailureMessage(error: unknown): string {
        if (error instanceof Error) {
            if (error.message.includes('Method not found') || error.message.includes('Unsupported request method')) {
                return 'Rebuilding the model index is not supported by the current language server build.';
            }
            return `Rebuilding the model index failed: ${error.message}`;
        }
        return 'Rebuilding the model index failed.';
    }
}
