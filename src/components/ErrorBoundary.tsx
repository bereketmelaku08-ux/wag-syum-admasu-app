import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  detail: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    detail: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let detail = error.message;
    try {
      const parsed = JSON.parse(error.message) as { error?: string };
      if (parsed && typeof parsed.error === 'string') {
        detail = parsed.error;
      }
    } catch {
      // Keep original message if not JSON
    }
    return { hasError: true, detail };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Application error boundary caught:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-50 px-4 py-16 text-slate-900">
          <div className="mx-auto max-w-md rounded-2xl border border-red-200 bg-white p-6 shadow-sm">
            <div className="mb-3 flex items-center gap-2.5 text-red-700">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <h1 className="text-base font-bold">የሲስተም ስህተት ተከስቷል / Application Error</h1>
            </div>
            <p className="mb-5 text-sm leading-relaxed text-slate-600">
              እባክዎ ገጹን እንደገና ያድሱ። {this.state.detail ? `(${this.state.detail})` : ''}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-blue-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-800"
            >
              <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>እንደገና አድስ / Reload</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
