// Copyright (c) 2026 Robert Bosch Manufacturing Solutions GmbH
//
// See the AUTHORS file(s) distributed with this work for additional
// information regarding authorship.
//
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// SPDX-License-Identifier: MPL-2.0

import * as assert from 'assert';
import * as vscode from 'vscode';
import {ModelIndexController, ModelIndexWindow, REBUILD_MODEL_INDEX_REQUEST} from '../modelIndex';
import type {RequestClient} from '../aspectValidation';
import type {ExtensionLogger} from '../outputChannel';

function createHarness(sendRequest: RequestClient['sendRequest']) {
    const errorMessages: string[] = [];
    const statusMessages: string[] = [];
    const window: ModelIndexWindow = {
        showErrorMessage: async message => errorMessages.push(message),
        setStatusBarMessage: text => {
            statusMessages.push(text);
            return new vscode.Disposable(() => undefined);
        },
    };
    const logger = {info: () => undefined, error: () => undefined} as unknown as ExtensionLogger;
    return {controller: new ModelIndexController({sendRequest}, window, logger), errorMessages, statusMessages};
}

suite('ModelIndexController', () => {
    test('reports the rebuild result in the status bar', async () => {
        const methods: string[] = [];
        const harness = createHarness(async <R>(method: string) => {
            methods.push(method);
            return {workspaceFiles: 3, externalFiles: 42} as R;
        });

        const result = await harness.controller.rebuildIndex();

        assert.deepStrictEqual(result, {workspaceFiles: 3, externalFiles: 42});
        assert.deepStrictEqual(methods, [REBUILD_MODEL_INDEX_REQUEST]);
        assert.deepStrictEqual(harness.statusMessages, ['$(check) Model index rebuilt: 3 workspace and 42 external model files.']);
        assert.deepStrictEqual(harness.errorMessages, []);
    });

    test('runs concurrent rebuild requests only once', async () => {
        let requests = 0;
        let resolveRequest: ((value: unknown) => void) | undefined;
        const harness = createHarness(<R>() => {
            requests++;
            return new Promise<R>(resolve => (resolveRequest = resolve as (value: unknown) => void));
        });

        const first = harness.controller.rebuildIndex();
        const second = harness.controller.rebuildIndex();
        resolveRequest?.({workspaceFiles: 0, externalFiles: 0});

        assert.strictEqual(await first, await second);
        assert.strictEqual(requests, 1);
    });

    test('reports an unsupported server build', async () => {
        const harness = createHarness(async () => {
            throw new Error('Unsupported request method: turtle/index/rebuild');
        });

        assert.strictEqual(await harness.controller.rebuildIndex(), undefined);
        assert.deepStrictEqual(harness.errorMessages, [
            'Rebuilding the model index is not supported by the current language server build.',
        ]);
    });
});
