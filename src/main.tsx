import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { createServiceRuntime } from './config/runtime'
import { RuntimeProvider } from './app/runtime-context'
import { router } from './app/router'
import { PrelaunchGate } from './components/prelaunch-gate'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Root element is missing.')

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, retry: 1 } } })

// No top-level await: the lazily loaded runtime chunk imports shared code from this entry chunk, which would deadlock.
void createServiceRuntime().then((runtime) => {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <PrelaunchGate skip={runtime.testMode}>
            <RouterProvider router={router} />
          </PrelaunchGate>
        </RuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  )
})
