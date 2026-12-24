import React from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from './contexts/AuthContext.tsx';
import { PlantProvider } from './contexts/PlantContext.tsx';
import { App } from './App.tsx';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Could not find root element to mount to');
}

const root = createRoot(rootElement);
root.render(
  <React.StrictMode>
    <AuthProvider>
      <PlantProvider>
        <App />
      </PlantProvider>
    </AuthProvider>
  </React.StrictMode>
);
