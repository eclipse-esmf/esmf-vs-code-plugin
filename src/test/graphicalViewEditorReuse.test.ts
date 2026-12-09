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

// Navigates from a Graphical View rendered by the real SAMM CLI into real VS Code editors and tab groups.

import * as assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type {GraphicalViewWindow} from '../graphicalView';
import {LspGraphicalViewClient} from '../graphicalViewClient';
import {
    createGraphicalViewHarnessWithWindow,
    GraphicalViewHarness,
    RecordingGraphicalViewClient,
    renderDeliveries,
    waitFor,
} from './graphicalViewTestHarness';
import {modelUri, openModel, renderWhenLoaded, SAMM_CLI_TIMEOUT_MS, SammCliSession, startSammCliSession, TEST_NAMESPACE} from './sammCliTestHarness';

const VEHICLE = modelUri('Vehicle.ttl');
const POSITION = modelUri('Position.ttl');

type EditorReuseHarness = GraphicalViewHarness<RecordingGraphicalViewClient, RecordingWindow>;

// Uses the real VS Code window but records warnings instead of showing notifications.
class RecordingWindow implements GraphicalViewWindow {
    readonly warnings: string[] = [];

    get activeTextEditor() {
        return vscode.window.activeTextEditor;
    }

    get tabGroups() {
        return vscode.window.tabGroups;
    }

    showWarningMessage(message: string): Thenable<unknown> {
        this.warnings.push(message);
        return Promise.resolve(undefined);
    }

    showTextDocument(uri: vscode.Uri, options?: vscode.TextDocumentShowOptions): Thenable<vscode.TextEditor> {
        return vscode.window.showTextDocument(uri, options);
    }
}

suite('Graphical View editor reuse (real SAMM CLI)', function () {
    this.timeout(SAMM_CLI_TIMEOUT_MS);
    // realpath: on macOS the temporary directory is a symlink, which would not match the paths the server reports.
    const scratchRoot = vscode.Uri.file(path.join(realpathSync(os.tmpdir()), `esmf-editor-reuse-${process.pid}`));
    let session: SammCliSession;

    suiteSetup(async () => {
        session = await startSammCliSession();
        await renderWhenLoaded(session.client, await openModel('Vehicle.ttl'), true);
    });

    suiteTeardown(async () => {
        await session?.dispose();
    });

    setup(async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    });

    teardown(async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await vscode.workspace.fs.delete(scratchRoot, {recursive: true, useTrash: false}).then(undefined, () => undefined);
    });

    async function createScratchFile(name: string, contents = `${name}\n`): Promise<vscode.Uri> {
        const uri = vscode.Uri.joinPath(scratchRoot, name);
        await vscode.workspace.fs.writeFile(uri, Buffer.from(contents));
        return uri;
    }

    async function openAcceptedGraphicalView(): Promise<EditorReuseHarness> {
        const harness = createGraphicalViewHarnessWithWindow(
            new RecordingWindow(),
            new RecordingGraphicalViewClient(new LspGraphicalViewClient(session.client)),
        );
        const source = vscode.window.activeTextEditor!.document.uri;
        harness.workspace.available.add(source.toString());
        await harness.commands.execute('semantic-models.openGraphicalView');
        await waitFor(() => renderDeliveries(harness.panels.panels[0]).length === 1, 'the rendered diagram');
        return harness;
    }

    async function clickHeader(harness: EditorReuseHarness, localName: string): Promise<void> {
        const {targets} = await harness.client.renders[0].result;
        const target = targets.find(candidate => candidate.kind === 'elementHeader' && candidate.elementUrn === `${TEST_NAMESPACE}${localName}`);
        assert.ok(target, `no header target for ${localName}`);
        const {version} = renderDeliveries(harness.panels.panels[0])[0];
        harness.panels.panels[0].emitMessage({type: 'navigate', version, targetId: target.id});
    }

    test('reuses the original visible source tab and does not create a second instance', async () => {
        const distracting = await createScratchFile('visible-distracting.txt');
        await vscode.window.showTextDocument(VEHICLE, {viewColumn: vscode.ViewColumn.One, preview: false});
        const harness = await openAcceptedGraphicalView();
        await vscode.window.showTextDocument(distracting, {viewColumn: vscode.ViewColumn.Two, preview: false});

        await clickHeader(harness, 'Vehicle');
        await waitForNavigation(VEHICLE, 'Vehicle', vscode.ViewColumn.One);

        assert.equal(textTabs(VEHICLE).length, 1);
        assert.equal(activeTextTabGroup(VEHICLE)?.viewColumn, vscode.ViewColumn.One);
        harness.controller.dispose();
    });

    test('finds and reuses a source tab hidden behind another tab in its group', async () => {
        const cover = await createScratchFile('hidden-cover.txt');
        const distracting = await createScratchFile('hidden-distracting.txt');
        await vscode.window.showTextDocument(VEHICLE, {viewColumn: vscode.ViewColumn.One, preview: false});
        const harness = await openAcceptedGraphicalView();
        await vscode.window.showTextDocument(cover, {viewColumn: vscode.ViewColumn.One, preview: false});
        await vscode.window.showTextDocument(distracting, {viewColumn: vscode.ViewColumn.Two, preview: false});
        assert.equal(textTabs(VEHICLE)[0]?.isActive, false);

        await clickHeader(harness, 'Vehicle');
        await waitForNavigation(VEHICLE, 'Vehicle', vscode.ViewColumn.One);

        assert.equal(textTabs(VEHICLE).length, 1);
        assert.equal(activeTextTabGroup(VEHICLE)?.viewColumn, vscode.ViewColumn.One);
        harness.controller.dispose();
    });

    test('opens a definition in another, unopened file once through the existing fallback placement', async () => {
        const distracting = await createScratchFile('fallback-distracting.txt');
        await vscode.window.showTextDocument(VEHICLE, {viewColumn: vscode.ViewColumn.One, preview: false});
        const harness = await openAcceptedGraphicalView();
        await vscode.window.showTextDocument(distracting, {viewColumn: vscode.ViewColumn.Two, preview: false});
        assert.equal(textTabs(POSITION).length, 0);

        await clickHeader(harness, 'Position');
        await waitForNavigation(POSITION, 'Position', vscode.ViewColumn.Two);

        assert.equal(textTabs(POSITION).length, 1);
        assert.equal(activeTextTabGroup(POSITION)?.viewColumn, vscode.ViewColumn.Two);
        harness.controller.dispose();
    });

    test('a retained target that no longer exists does not open or focus another tab', async () => {
        // A copy in the same namespace layout, so the model can be edited without touching the shared test models.
        const source = vscode.Uri.joinPath(scratchRoot, 'org.eclipse.esmf.test', '1.0.0', 'Movement.ttl');
        await vscode.workspace.fs.copy(modelUri('Movement.ttl'), source, {overwrite: true});
        const distracting = await createScratchFile('not-found-distracting.txt');
        const editor = await vscode.window.showTextDocument(source, {viewColumn: vscode.ViewColumn.One, preview: false});
        await renderWhenLoaded(session.client, source, true);
        const harness = await openAcceptedGraphicalView();
        await vscode.window.showTextDocument(distracting, {viewColumn: vscode.ViewColumn.Two, preview: false});

        await renameElement(editor.document, ':Speed', ':Velocity');
        await waitForElementRemoved(source, `${TEST_NAMESPACE}Speed`);
        const selectionBeforeClick = editor.selection;
        await clickHeader(harness, 'Speed');
        await waitFor(() => harness.window.warnings.length === 1, 'the navigation warning');

        assert.deepEqual(harness.window.warnings, ['The graphical target no longer exists in the current model.']);
        assert.equal(vscode.window.tabGroups.activeTabGroup.viewColumn, vscode.ViewColumn.Two);
        assert.equal(textTabs(source).length, 1);
        assert.ok(editor.selection.isEqual(selectionBeforeClick));
        harness.controller.dispose();
    });

    async function renameElement(document: vscode.TextDocument, from: string, to: string): Promise<void> {
        const edit = new vscode.WorkspaceEdit();
        const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
        edit.replace(document.uri, fullRange, document.getText().split(from).join(to));
        assert.ok(await vscode.workspace.applyEdit(edit));
        assert.ok(await document.save());
    }

    // The server applies the edit asynchronously; resolve directly until it no longer knows the element.
    async function waitForElementRemoved(source: vscode.Uri, elementUrn: string): Promise<void> {
        const client = new LspGraphicalViewClient(session.client);
        const cancellation = new vscode.CancellationTokenSource();
        try {
            const deadline = Date.now() + 30_000;
            for (;;) {
                const result = await client.resolveElement({sourceUri: source.toString(), elementUrn}, cancellation.token);
                if (result.warning === 'notFound') {
                    return;
                }
                assert.ok(Date.now() < deadline, `${elementUrn} still resolves: ${JSON.stringify(result)}`);
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        } finally {
            cancellation.dispose();
        }
    }
});

function textTabs(uri: vscode.Uri): vscode.Tab[] {
    return vscode.window.tabGroups.all
        .flatMap(group => group.tabs)
        .filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
}

function activeTextTabGroup(uri: vscode.Uri): vscode.TabGroup | undefined {
    return vscode.window.tabGroups.all.find(group =>
        group.tabs.some(tab => tab.isActive && tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()),
    );
}

// activeTextEditor follows keyboard focus, which does not move while the test window is in the background,
// so navigation is observed through the active tab group and the selection of the editor visible in it.
async function waitForNavigation(uri: vscode.Uri, selectedText: string, viewColumn: vscode.ViewColumn): Promise<void> {
    await waitFor(() => {
        const editor = vscode.window.visibleTextEditors.find(
            candidate => candidate.viewColumn === viewColumn && candidate.document.uri.toString() === uri.toString(),
        );
        return (
            vscode.window.tabGroups.activeTabGroup.viewColumn === viewColumn
            && editor !== undefined
            && editor.document.getText(editor.selection) === selectedText
        );
    }, `navigation to ${selectedText} in ${uri.fsPath}`);
}
