import { writable } from 'svelte/store';

const DB_NAME = 'myCacheDB';
const STORE_NAME = 'cacheStore';
const CACHE_KEY = 'searchPatternSet';

function openDB() {
  return new Promise((resolve, reject) => {
    // Check if running in browser environment
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available (SSR context)'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getFromDB(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function saveToDB(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function exportDB() {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const store = tx.objectStore(STORE_NAME);
  const entries = [];

  return new Promise((resolve, reject) => {
    const cursor = store.openCursor();
    cursor.onsuccess = (e) => {
      const cur = e.target.result;
      if (cur) {
        entries.push({ key: cur.key, value: cur.value });
        cur.continue();
      } else {
        const searchPatternEntry = entries.find(entry => entry.key === CACHE_KEY);
        if (searchPatternEntry && Array.isArray(searchPatternEntry.value)) {
          // pattern_0 ("Others-xx") is the hidden per-dataset baseline; it is rebuilt every time a dataset
          // loads, so it is not exported (otherwise one extra file per visited dataset)
          const patterns = searchPatternEntry.value.filter((p) => p?.id !== 'pattern_0');
          
          if (patterns.length === 0) {
            alert('No patterns to export');
            resolve();
            return;
          }

          // Create separate files for each pattern
          patterns.forEach((pattern, index) => {
            const patternData = {
              key: CACHE_KEY,
              value: [pattern]
            };
            
            const blob = new Blob([JSON.stringify([patternData])], { 
              type: 'application/octet-stream' 
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            
            // Use pattern name and ID as file name
            const safeName = (pattern.name || 'Unnamed').replace(/[^a-zA-Z0-9]/g, '_');
            const fileName = `${safeName}_${pattern.id}_${pattern.dataset}.bin`;
            a.download = fileName;
            
            setTimeout(() => {
              a.click();
              URL.revokeObjectURL(url);
            }, index * 100);
          });
          
          console.log(`Export complete: ${patterns.length} pattern files created`);
        } else {
          const blob = new Blob([JSON.stringify(entries)], { 
            type: 'application/octet-stream' 
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${DB_NAME}_all.bin`;
          a.click();
          URL.revokeObjectURL(url);
          console.log('Export complete: all data exported');
        }
        
        resolve();
      }
    };
    cursor.onerror = () => reject(cursor.error);
  });
}

export async function exportSinglePattern(patternId) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const store = tx.objectStore(STORE_NAME);
  
  return new Promise((resolve, reject) => {
    const req = store.get(CACHE_KEY);
    req.onsuccess = () => {
      const patterns = req.result || [];
      const pattern = patterns.find(p => p.id === patternId);
      
      if (!pattern) {
        alert('Pattern not found');
        resolve();
        return;
      }

      const patternData = {
        key: CACHE_KEY,
        value: [pattern]
      };
      
      const blob = new Blob([JSON.stringify([patternData])], { 
        type: 'application/octet-stream' 
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      
      const safeName = (pattern.name || 'Unnamed').replace(/[^a-zA-Z0-9]/g, '_');
      const fileName = `${safeName}_${pattern.id}_${pattern.dataset}.bin`;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      
      console.log(`Single pattern exported: ${fileName}`);
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

const patternKey = (item) => `${item?.id ?? 'unknown'}::${item?.dataset ?? 'default'}`;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isImportKey = (key) => typeof key === 'string' || typeof key === 'number' ||
  (Array.isArray(key) && key.every(isImportKey));

// Shared example patterns ship without an id. Derive a stable one from the content so
// importing the same file twice is still deduped.
function derivePatternId(item) {
  const text = JSON.stringify([item.name, item.dataset, item.pattern]) ?? '';
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `pattern_${h.toString(36)}`;
}

export function parseImportFile(text) {
  const fail = (error) => ({ ok: false, items: [], errors: [error] });
  let items;
  try {
    items = JSON.parse(text);
  } catch {
    return fail('The file does not contain valid JSON.');
  }
  if (!Array.isArray(items)) return fail('Expected an array of import entries.');

  let hasPatterns = false;
  for (const entry of items) {
    if (!isObject(entry) || !isImportKey(entry.key) || !Object.hasOwn(entry, 'value')) {
      return fail('Each import entry must have a valid key and a value.');
    }
    if (entry.key !== CACHE_KEY) continue;
    hasPatterns = true;
    if (!Array.isArray(entry.value)) return fail('searchPatternSet must contain an array.');
    for (const item of entry.value) {
      if (isObject(item) && item.id == null) item.id = derivePatternId(item);
      if (!isObject(item) || typeof item.id !== 'string' || !item.id.length ||
          typeof item.dataset !== 'string' || !item.dataset.length) {
        return fail('Each pattern must have a non-empty id and dataset.');
      }
    }
  }
  if (!hasPatterns) return fail('The file is missing a searchPatternSet entry.');
  return { ok: true, items, errors: [] };
}

export function mergePatternItems(existing, incoming) {
  const existingKeys = new Set(existing.map(patternKey));
  return [...existing, ...incoming.filter(item => !existingKeys.has(patternKey(item)))];
}

async function importDBFromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const raw = reader.result;
        if (!(raw instanceof ArrayBuffer)) {
          throw new Error('Invalid file format: expected binary data');
        }
        const { ok, items, errors } = parseImportFile(new TextDecoder().decode(raw));
        if (!ok) throw new Error(errors.join(' '));
        const importedItems = items.filter(entry => entry.key !== CACHE_KEY);
        const patterns = items.flatMap(entry => entry.key === CACHE_KEY ? entry.value : []);
        importedItems.push({ key: CACHE_KEY, value: patterns });

        const db = await openDB();
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);

        for (const { key, value: importedValue } of importedItems) {
          const getRequest = store.get(key);

          getRequest.onsuccess = () => {
            const existingValue = getRequest.result;
            let mergedValue;

            if (key === CACHE_KEY) {
              const existingItems = Array.isArray(existingValue) ? existingValue : [];
              const incomingItems = Array.isArray(importedValue) ? importedValue : [];
              mergedValue = mergePatternItems(existingItems, incomingItems);
              // console.log(`Merged ${mergedValue.length - existingItems.length} new items into ${key}`);
            } else if (Array.isArray(existingValue) && Array.isArray(importedValue)) {
              mergedValue = [...existingValue, ...importedValue];
            } else if (
              existingValue && importedValue &&
              typeof existingValue === 'object' &&
              typeof importedValue === 'object'
            ) {
              mergedValue = { ...existingValue, ...importedValue };
            } else {
              mergedValue = importedValue;
            }

            store.put(mergedValue, key);
          };

          getRequest.onerror = () => {
            store.put(importedValue, key);
          };
        }

        tx.oncomplete = async () => {
          console.log('Import complete');
          // Refresh the store with updated data
          try {
            const updatedData = await getFromDB(CACHE_KEY);
            searchPatternSet.set(updatedData);
            // console.log('Store updated with imported data:', updatedData);
          } catch (error) {
            console.warn('Failed to refresh store:', error);
          }
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      } catch (e) {
        reject(e);
      }
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

export function triggerImport() {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.bin';
    
    // Handle file selection
    input.onchange = async () => {
      const file = input.files[0];
      if (file) {
        try {
          // console.log('Starting import of file:', file.name, 'Size:', file.size);
          await importDBFromFile(file);
          console.log('Import completed successfully!');
          resolve();
        } catch (error) {
          console.error('Import failed:', error);
          reject(error);
        }
      } else {
        resolve(); // No file selected
      }
    };
    
    // Handle file dialog cancellation
    input.oncancel = () => {
      resolve(); // User cancelled file selection
    };
    
    input.click();
  });
}

// Svelte writable store synced to IndexedDB
export const searchPatternSet = writable([]);

// Only initialize IndexedDB in browser environment
if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
  getFromDB(CACHE_KEY)
    .then(initialValue => {
      searchPatternSet.set(initialValue);
      // console.log('Loaded from IndexedDB:', initialValue);

      // Every change rewrites the whole list (sessions, charts, feature tables), which blocks the page
      // while it is copied. Wait briefly so a burst of changes is written once, and write straight
      // away if the tab is being hidden or closed.
      let latest;
      let saveTimer = null;
      const flush = () => {
        if (saveTimer === null) return;
        clearTimeout(saveTimer);
        saveTimer = null;
        saveToDB(CACHE_KEY, latest).catch(err => console.warn('Failed to save to IndexedDB:', err));
      };
      searchPatternSet.subscribe(value => {
        latest = value;
        if (saveTimer !== null) clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, 200);
      });
      window.addEventListener('pagehide', flush);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
      });
    })
    .catch(err => {
      console.warn('Failed to load from IndexedDB:', err);
    });
}

  export async function loadPattern(dir = '/static/patterns/load') {
  try {
    const listRes = await fetch(`${dir}/filelist.json`);
    if (!listRes.ok)
      throw new Error(`Cannot read ${dir}/filelist.json — status ${listRes.status}`);
    const fileNames = await listRes.json();

    for (const name of fileNames) {
      const fileRes = await fetch(`${dir}/${name}`);
      if (!fileRes.ok) {
        console.warn(`Skip ${name}: HTTP ${fileRes.status}`);
        continue;
      }
      const blob = await fileRes.blob();
      const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
      await importDBFromFile(file);  
      // console.info(`Imported ${name}`);
    }

    // console.info(`loadPattern(): finished — ${fileNames.length} file(s) processed.`);
  } catch (err) {
    console.error('loadPattern(): failed →', err);
    throw err;   
  }
}


/*
  Console Tool Usage:

  Export all patterns as separate files:
    import('/src/components/cache.js').then(mod => mod.exportDB())

  Export single pattern:
    import('/src/components/cache.js').then(mod => mod.exportSinglePattern('pattern_1234567890'))

  Import & merge:
    import('/src/components/cache.js').then(mod => mod.triggerImport())

  Clear DB:
    indexedDB.deleteDatabase('myCacheDB')
*/
