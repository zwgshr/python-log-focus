import * as vscode from 'vscode';
import { DimmerMode, PluginConfig } from './types';
import { getPluginConfig, setPluginMode } from './config';
import { LogDecorator } from './decorator';
import { PythonLogFoldingProvider } from './folding';
import { CONFIG_SECTION } from './constants';

export function activate(context: vscode.ExtensionContext): void {
  let config: PluginConfig = getPluginConfig();
  const decorator = new LogDecorator(config);
  const foldingProvider = new PythonLogFoldingProvider(decorator);

  // Track folding header lines auto-folded by this extension per document URI
  const autoFoldedLinesByDoc = new Map<string, Set<number>>();
  let foldingSyncSeq = 0;

  // Status Bar Item
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = 'pythonLogFocus.switchMode';
  context.subscriptions.push(statusBarItem);

  function updateStatusBar(): void {
    if (!config.showStatusBarItem) {
      statusBarItem.hide();
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'python') {
      statusBarItem.hide();
      return;
    }

    switch (config.mode) {
      case 'dim':
        statusBarItem.text = '$(eye) Log: Dim';
        statusBarItem.tooltip = 'Python Log: 视觉淡化 (点击切换模式, Alt+L 轮换)';
        break;
      case 'mask':
        statusBarItem.text = '$(fold) Log: Mask';
        statusBarItem.tooltip = 'Python Log: 内联遮罩 (点击切换模式, Alt+L 轮换)';
        break;
      case 'hide':
        statusBarItem.text = '$(eye-closed) Log: Hide';
        statusBarItem.tooltip = 'Python Log: 隐藏日志 (点击切换模式, Alt+L 轮换)';
        break;
      case 'off':
        statusBarItem.text = '$(circle-slash) Log: Off';
        statusBarItem.tooltip = 'Python Log: 关闭 (点击切换模式, Alt+L 轮换)';
        break;
    }
    statusBarItem.show();
  }

  // Update all visible editors
  function updateAllVisibleEditors(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.languageId === 'python') {
        decorator.updateEditor(editor);
      }
    }
    updateStatusBar();
  }

  // Shift tracked auto-folded line numbers when text edits insert/delete lines
  function syncAutoFoldedLinesOnDocChange(event: vscode.TextDocumentChangeEvent): void {
    const uri = event.document.uri.toString();
    const tracked = autoFoldedLinesByDoc.get(uri);
    if (!tracked || tracked.size === 0) return;

    let lines = tracked;
    for (const change of event.contentChanges) {
      const startLine = change.range.start.line;
      const endLine = change.range.end.line;
      const oldSpan = endLine - startLine;
      const newSpan = change.text.split('\n').length - 1;
      const delta = newSpan - oldSpan;

      if (delta === 0 && startLine === endLine) {
        continue;
      }

      const next = new Set<number>();
      for (const line of lines) {
        if (line < startLine) {
          next.add(line);
        } else if (line > endLine) {
          const shifted = line + delta;
          if (shifted >= 0) {
            next.add(shifted);
          }
        }
        // Lines inside the edited range are dropped to avoid unfolding unrelated user folds
      }
      lines = next;
    }

    if (lines.size > 0) {
      autoFoldedLinesByDoc.set(uri, lines);
    } else {
      autoFoldedLinesByDoc.delete(uri);
    }
  }

  // Debounced update for active editor
  let editTimer: NodeJS.Timeout | undefined;
  function triggerDocUpdate(doc: vscode.TextDocument): void {
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(() => {
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document === doc) {
          decorator.updateEditor(editor);
        }
      }
    }, 120);
  }

  let selectionTimer: NodeJS.Timeout | undefined;
  function triggerSelectionUpdate(editor: vscode.TextEditor): void {
    if (!config.unfoldOnCursor) return;
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      if (vscode.window.activeTextEditor === editor) {
        decorator.updateEditor(editor);
      }
    }, 40);
  }

  // Execute VS Code fold/unfold safely on the active editor's selectionLines
  async function runFoldCommand(
    command: 'editor.fold' | 'editor.unfold',
    editor: vscode.TextEditor,
    lines: number[]
  ): Promise<number> {
    if (editor !== vscode.window.activeTextEditor) {
      return 0;
    }

    const lineCount = editor.document.lineCount;
    const validLines = Array.from(new Set(lines))
      .filter(line => line >= 0 && line < lineCount)
      .sort((a, b) => a - b);

    if (validLines.length === 0) {
      return 0;
    }

    await vscode.commands.executeCommand(command, {
      levels: 1,
      selectionLines: validLines
    });
    return validLines.length;
  }

  // Synchronize auto-folding for the active editor when mode/config/active editor changes
  async function syncFoldingForEditor(
    editor: vscode.TextEditor,
    refreshProvider: boolean
  ): Promise<void> {
    if (!editor || editor.document.languageId !== 'python') return;

    const seq = ++foldingSyncSeq;
    const uri = editor.document.uri.toString();
    const prevLines = autoFoldedLinesByDoc.get(uri) ?? new Set<number>();
    const targetLines = decorator.getAutoFoldStartLines(editor.document);
    const targetSet = new Set(targetLines);

    const toUnfold = Array.from(prevLines).filter(line => !targetSet.has(line));
    if (toUnfold.length > 0 && vscode.window.activeTextEditor === editor) {
      await runFoldCommand('editor.unfold', editor, toUnfold);
    }

    if (seq !== foldingSyncSeq) return;

    if (refreshProvider) {
      foldingProvider.fireDidChangeFoldingRanges();
    }

    if (targetLines.length > 0) {
      const delay = refreshProvider ? 100 : 80;
      setTimeout(async () => {
        if (seq !== foldingSyncSeq) return;
        if (vscode.window.activeTextEditor !== editor) return;
        const latestTargets = decorator.getAutoFoldStartLines(editor.document);
        if (latestTargets.length > 0) {
          await runFoldCommand('editor.fold', editor, latestTargets);
          autoFoldedLinesByDoc.set(uri, new Set(latestTargets));
        } else {
          autoFoldedLinesByDoc.delete(uri);
        }
      }, delay);
    } else {
      autoFoldedLinesByDoc.delete(uri);
    }
  }

  // Helper to fold all multiline logs (and hide blocks when in hide mode)
  async function foldAllLogs(editor?: vscode.TextEditor): Promise<number> {
    const targetEditor = editor || vscode.window.activeTextEditor;
    if (!targetEditor || targetEditor.document.languageId !== 'python') return 0;
    if (targetEditor !== vscode.window.activeTextEditor) return 0;

    const uri = targetEditor.document.uri.toString();
    const lines =
      config.mode === 'hide' && config.hideFoldLines
        ? decorator.getHideFoldingSpans(targetEditor.document).map(span => span.startLine)
        : decorator
            .getLogItems(targetEditor.document)
            .filter(it => it.isMultiline)
            .map(it => it.startLine);

    const count = await runFoldCommand('editor.fold', targetEditor, lines);
    if (count > 0) {
      const existing = autoFoldedLinesByDoc.get(uri) ?? new Set<number>();
      for (const line of lines) existing.add(line);
      autoFoldedLinesByDoc.set(uri, existing);
    }
    return count;
  }

  // Helper to unfold all multiline logs and any hide-folded blocks
  async function unfoldAllLogs(editor?: vscode.TextEditor): Promise<number> {
    const targetEditor = editor || vscode.window.activeTextEditor;
    if (!targetEditor || targetEditor.document.languageId !== 'python') return 0;
    if (targetEditor !== vscode.window.activeTextEditor) return 0;

    const uri = targetEditor.document.uri.toString();
    const tracked = autoFoldedLinesByDoc.get(uri) ?? new Set<number>();
    const multilineLines = decorator
      .getLogItems(targetEditor.document)
      .filter(it => it.isMultiline)
      .map(it => it.startLine);
    const hideLines =
      config.mode === 'hide' && config.hideFoldLines
        ? decorator.getHideFoldingSpans(targetEditor.document).map(span => span.startLine)
        : [];

    const combined = Array.from(new Set([...tracked, ...multilineLines, ...hideLines]));
    const count = await runFoldCommand('editor.unfold', targetEditor, combined);
    autoFoldedLinesByDoc.delete(uri);
    return count;
  }

  // Centralized mode change handler
  async function applyModeChange(newMode: DimmerMode): Promise<void> {
    if (config.mode === newMode) return;

    await setPluginMode(newMode);
    // onDidChangeConfiguration normally already updated state and triggered folding sync
    if (config.mode === newMode) return;

    config = getPluginConfig();
    decorator.updateConfig(config);
    updateAllVisibleEditors();

    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor && activeEditor.document.languageId === 'python') {
      await syncFoldingForEditor(activeEditor, true);
    } else {
      foldingProvider.fireDidChangeFoldingRanges();
    }
  }

  // 1. Switch Mode Command (QuickPick)
  const switchModeCmd = vscode.commands.registerCommand(
    'pythonLogFocus.switchMode',
    async () => {
      interface ModePickItem extends vscode.QuickPickItem {
        mode: DimmerMode;
      }

      const items: ModePickItem[] = [
        {
          label: '$(eye) 视觉淡化 (Dim)',
          description: '保持代码结构，降低日志对比度/半透明显示',
          detail: config.mode === 'dim' ? '✓ 当前已激活' : undefined,
          mode: 'dim'
        },
        {
          label: '$(fold) 内联遮罩 (Mask)',
          description: '融合淡化与紧凑占位标签，并自动折叠跨行多行日志',
          detail: config.mode === 'mask' ? '✓ 当前已激活' : undefined,
          mode: 'mask'
        },
        {
          label: '$(eye-closed) 隐藏日志 (Hide)',
          description: '隐藏日志文本并安全折叠独占日志行以消除空行',
          detail: config.mode === 'hide' ? '✓ 当前已激活' : undefined,
          mode: 'hide'
        },
        {
          label: '$(circle-slash) 关闭 (Off)',
          description: '恢复默认显示，不应用任何样式',
          detail: config.mode === 'off' ? '✓ 当前已激活' : undefined,
          mode: 'off'
        }
      ];

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `当前模式: ${config.mode.toUpperCase()}。请选择日志显示模式:`
      });

      if (picked) {
        await applyModeChange(picked.mode);
        vscode.window.setStatusBarMessage(`Python Log 模式已切换为: ${picked.mode}`, 2500);
      }
    }
  );

  // 2. Cycle Mode Command (Dim -> Mask -> Hide -> Off -> Dim)
  const cycleModeCmd = vscode.commands.registerCommand(
    'pythonLogFocus.cycleMode',
    async () => {
      const cycleOrder: Record<DimmerMode, DimmerMode> = {
        dim: 'mask',
        mask: 'hide',
        hide: 'off',
        off: 'dim'
      };
      const nextMode = cycleOrder[config.mode];

      await applyModeChange(nextMode);
      vscode.window.setStatusBarMessage(`Python Log: 已切换为 ${nextMode.toUpperCase()}`, 2000);
    }
  );

  // 3. Toggle Dim Mode
  const toggleDimCmd = vscode.commands.registerCommand(
    'pythonLogFocus.toggleDim',
    async () => {
      const nextMode: DimmerMode = config.mode === 'dim' ? 'off' : 'dim';
      await applyModeChange(nextMode);
    }
  );

  // 4. Toggle Mask Mode
  const toggleMaskCmd = vscode.commands.registerCommand(
    'pythonLogFocus.toggleMask',
    async () => {
      const nextMode: DimmerMode = config.mode === 'mask' ? 'off' : 'mask';
      await applyModeChange(nextMode);
    }
  );

  // 5. Toggle Hide Mode
  const toggleHideCmd = vscode.commands.registerCommand(
    'pythonLogFocus.toggleHide',
    async () => {
      const nextMode: DimmerMode = config.mode === 'hide' ? 'off' : 'hide';
      await applyModeChange(nextMode);
    }
  );

  // 6. Fold All Multiline Logs (or Hide Blocks)
  const foldAllLogsCmd = vscode.commands.registerCommand(
    'pythonLogFocus.foldAllLogs',
    async () => {
      const count = await foldAllLogs();
      if (count > 0) {
        vscode.window.setStatusBarMessage(`已折叠 ${count} 处日志区域`, 2000);
      } else {
        vscode.window.setStatusBarMessage('当前文档未发现可折叠的日志区域', 2000);
      }
    }
  );

  // 7. Unfold All Multiline Logs (and Hide Blocks)
  const unfoldAllLogsCmd = vscode.commands.registerCommand(
    'pythonLogFocus.unfoldAllLogs',
    async () => {
      const count = await unfoldAllLogs();
      if (count > 0) {
        vscode.window.setStatusBarMessage(`已展开 ${count} 处日志区域`, 2000);
      } else {
        vscode.window.setStatusBarMessage('当前文档未发现可展开的日志区域', 2000);
      }
    }
  );

  // Register Folding Provider unconditionally so runtime config/mode changes take effect immediately
  const foldingRegistration = vscode.languages.registerFoldingRangeProvider('python', foldingProvider);

  // Event Subscriptions
  context.subscriptions.push(
    switchModeCmd,
    cycleModeCmd,
    toggleDimCmd,
    toggleMaskCmd,
    toggleHideCmd,
    foldAllLogsCmd,
    unfoldAllLogsCmd,
    foldingRegistration,
    foldingProvider,
    decorator
  );

  // Active editor change
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor && editor.document.languageId === 'python') {
        decorator.updateEditor(editor);
        const targets = decorator.getAutoFoldStartLines(editor.document);
        if (targets.length > 0) {
          syncFoldingForEditor(editor, false);
        }
      }
      updateStatusBar();
    })
  );

  // Visible editors change
  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(editors => {
      for (const editor of editors) {
        if (editor.document.languageId === 'python') {
          decorator.updateEditor(editor);
        }
      }
      updateStatusBar();
    })
  );

  // Document text change
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document.languageId === 'python') {
        syncAutoFoldedLinesOnDocChange(event);
        triggerDocUpdate(event.document);
      }
    })
  );

  // Clean up tracked lines when documents close
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument(doc => {
      autoFoldedLinesByDoc.delete(doc.uri.toString());
    })
  );

  // Selection change (unfold on cursor)
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection(event => {
      if (event.textEditor.document.languageId === 'python') {
        triggerSelectionUpdate(event.textEditor);
      }
    })
  );

  // Configuration change
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(CONFIG_SECTION)) {
        const oldMode = config.mode;
        const oldHideFoldLines = config.hideFoldLines;
        const oldMultilineFolding = config.multilineFolding;
        config = getPluginConfig();
        decorator.updateConfig(config);
        updateAllVisibleEditors();

        const foldingConfigChanged =
          oldMode !== config.mode ||
          oldHideFoldLines !== config.hideFoldLines ||
          oldMultilineFolding !== config.multilineFolding;

        if (foldingConfigChanged) {
          const activeEditor = vscode.window.activeTextEditor;
          if (activeEditor && activeEditor.document.languageId === 'python') {
            syncFoldingForEditor(activeEditor, true);
          } else {
            foldingProvider.fireDidChangeFoldingRanges();
          }
        }
      }
    })
  );

  // Initial render
  updateAllVisibleEditors();
  const initialEditor = vscode.window.activeTextEditor;
  if (initialEditor && initialEditor.document.languageId === 'python') {
    if (decorator.getAutoFoldStartLines(initialEditor.document).length > 0) {
      syncFoldingForEditor(initialEditor, false);
    }
  }
}

export function deactivate(): void {
  // cleanup automatically handled by subscriptions
}
