import * as vscode from 'vscode';
import { LogDecorator } from './decorator';

export class PythonLogFoldingProvider implements vscode.FoldingRangeProvider, vscode.Disposable {
  private readonly _onDidChangeFoldingRanges = new vscode.EventEmitter<void>();
  public readonly onDidChangeFoldingRanges: vscode.Event<void> = this._onDidChangeFoldingRanges.event;

  constructor(private decorator: LogDecorator) {}

  public fireDidChangeFoldingRanges(): void {
    this._onDidChangeFoldingRanges.fire();
  }

  public provideFoldingRanges(
    document: vscode.TextDocument,
    _context: vscode.FoldingContext,
    _token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.FoldingRange[]> {
    if (document.languageId !== 'python' || !this.decorator.getConfig().multilineFolding) {
      return [];
    }

    return this.decorator.getFoldingRanges(document);
  }

  public dispose(): void {
    this._onDidChangeFoldingRanges.dispose();
  }
}
