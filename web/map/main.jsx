import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { createHomeSource } from './source.mjs';

createRoot(document.getElementById('root')).render(<App source={createHomeSource({ search: location.search })} />);
