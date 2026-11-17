import { useContext } from 'react';

import { ToastContext, type ToastApi } from '../lib/toast';

/** 全局提示。调用方是页面深处的行和对话框，用 props 传要穿好几层，所以走 Context */
export function useToast(): ToastApi {
  return useContext(ToastContext);
}
