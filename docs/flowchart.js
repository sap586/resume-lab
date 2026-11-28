const repo = 'sap586/resume-lab';
const sourcePath = 'tex/flowchart-modifiable.tex';
const workflow = 'build-from-json.yml';
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const statePattern = /(% FLOWCHART_STATE_START\r?\n)([\s\S]*?)(\r?\n% FLOWCHART_STATE_END)/;
const generatedPattern = /(% GENERATED_NODES_START\r?\n)([\s\S]*?)(\r?\n% GENERATED_NODES_END)/;
const localServerHelp = 'Browsers block local file access from file:// pages. Run `python -m http.server 8000` from the repository root, then open http://localhost:8000/docs/MFCG.html.';

const form = document.getElementById('flowchartForm');
const nodesList = document.getElementById('flowchartNodes');
const flowchartViewport = document.getElementById('flowchartViewport');
const flowchartScaleWrapper = document.getElementById('flowchartScaleWrapper');
const flowchartCanvas = document.getElementById('flowchartCanvas');
const connectionsSvg = document.getElementById('connectionsSvg');
const emptyFlowchart = document.getElementById('emptyFlowchart');
const zoomLevel = document.getElementById('zoomLevel');
const addNodeButton = document.getElementById('addNodeButton');
const nodeTypeMenu = document.getElementById('nodeTypeMenu');
const cancelConnectionButton = document.getElementById('cancelConnectionButton');
const finishButton = document.getElementById('finishButton');
const filenameField = document.getElementById('pdfName');
const tokenField = document.getElementById('githubToken');
const status = document.getElementById('status');
const compileButton = document.getElementById('compileButton');
const pdfList = document.getElementById('pdfList');
const selectAllPdfs = document.getElementById('selectAllPdfs');
const downloadSelected = document.getElementById('downloadSelected');
const downloadStatus = document.getElementById('downloadStatus');

let flowchart = { nodes: [], nextId: 1 };
let loaded = false;
let locked = false;
let saving = false;
let pendingConnection = null;
let pendingPointer = null;
let nodeElements = new Map();
let zoom = 1;
let canvasWidth = 1800;
let canvasHeight = 1200;
const canvasPadding = 1200;

function setStatus(message) {
    status.textContent = message;
}

function decodeContent(content) {
    const bytes = Uint8Array.from(atob(content.replace(/\s/g, '')), character => character.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

function encodeContent(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function escapeLatex(text) {
    const escaped = {
        '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}',
        '&': '\\&', '%': '\\%', '$': '\\$', '#': '\\#',
        '_': '\\_', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}'
    };
    return text.replace(/[\\{}&%$#_~^]/g, character => escaped[character]);
}

function latexNodeText(text) {
    return text.split(/\r?\n/).map(line => {
        const bullet = /^\s*(?:[-*]\s+|•\s*)/.exec(line);
        if (bullet) return `\\textbullet\\ ${escapeLatex(line.slice(bullet[0].length))}`;
        return escapeLatex(line);
    }).join('\\\\\n');
}

async function githubRequest(url, token, options = {}) {
    const response = await fetch(url, {
        ...options,
        headers: {
            Accept: 'application/vnd.github+json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...options.headers
        }
    });
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || `GitHub request failed (${response.status})`);
    }
    return response.status === 204 ? null : response.json();
}

function parseFlowchart(source) {
    const match = source.match(statePattern);
    if (!match) throw new Error('Flowchart state markers are missing from the TeX file.');

    let state;
    try {
        state = JSON.parse(match[2].replace(/^\s*%\s?/, ''));
    } catch {
        throw new Error('Saved flowchart data is not valid JSON.');
    }
    if (!state || !Array.isArray(state.nodes)) {
        throw new Error('Saved flowchart data has an invalid format.');
    }
    if (state.nodes.some(node => !node || typeof node !== 'object')) {
        throw new Error('Saved flowchart contains an invalid step.');
    }
    const nodeIds = new Set(state.nodes.map(node => node.id));
    if (nodeIds.size !== state.nodes.length) {
        throw new Error('Saved flowchart contains duplicate step identifiers.');
    }
    for (const node of state.nodes) {
        if (!Number.isInteger(node.id) || node.id < 1 || !['process', 'decision'].includes(node.type) ||
            typeof node.text !== 'string' ||
            (node.type === 'process' && node.next !== null && !Number.isInteger(node.next)) ||
            (node.type === 'decision' &&
                (node.yes !== null && !Number.isInteger(node.yes) ||
                 node.no !== null && !Number.isInteger(node.no))) ||
            (node.x !== undefined && !Number.isFinite(node.x)) ||
            (node.y !== undefined && !Number.isFinite(node.y))) {
            throw new Error('Saved flowchart contains an invalid step.');
        }
        const targets = node.type === 'process' ? [node.next] : [node.yes, node.no];
        if (targets.some(target => target !== null && (!nodeIds.has(target) || target === node.id))) {
            throw new Error('Saved flowchart contains an invalid connection.');
        }
    }
    return {
        nodes: state.nodes.map((node, index) => {
            const position = defaultPosition(index);
            return {
                ...node,
                x: Number.isFinite(node.x) ? node.x : position.x,
                y: Number.isFinite(node.y) ? node.y : position.y
            };
        }),
        nextId: Number.isInteger(state.nextId)
            ? Math.max(state.nextId, ...state.nodes.map(node => node.id + 1), 1)
            : Math.max(...state.nodes.map(node => node.id + 1), 1)
    };
}

async function loadSource() {
    if (location.protocol === 'file:') {
        throw new Error(localServerHelp);
    }
    if (['localhost', '127.0.0.1'].includes(location.hostname)) {
        const response = await fetch('../tex/flowchart-modifiable.tex');
        if (!response.ok) throw new Error(`Could not read the local TeX file (${response.status}).`);
        return response.text();
    }
    const file = await githubRequest(
        `https://api.github.com/repos/${repo}/contents/${sourcePath}?ref=main`,
        tokenField.value.trim()
    );
    return decodeContent(file.content);
}

async function loadFlowchart() {
    try {
        flowchart = parseFlowchart(await loadSource());
        loaded = true;
        renderNodes();
        updateActions();
        setStatus(flowchart.nodes.length
            ? 'Saved flow chart loaded. Add or edit steps, then finish to lock it.'
            : 'Add a process or decision step to begin.');
    } catch (error) {
        setStatus(`Could not load the flow chart: ${error.message}`);
    }
}

function defaultPosition(index) {
    const commonPositions = [
        { x: 480, y: 160 },
        { x: 480, y: 440 },
        { x: 160, y: 440 },
        { x: 800, y: 440 },
        { x: 480, y: 760 }
    ];
    if (index < commonPositions.length) return commonPositions[index];
    const extraIndex = index - commonPositions.length;
    return {
        x: 140 + (extraIndex % 4) * 420,
        y: 760 + Math.floor(extraIndex / 4) * 280
    };
}

function setZoom(nextZoom, clientX, clientY) {
    const viewportRect = flowchartViewport.getBoundingClientRect();
    const anchorX = clientX === undefined ? viewportRect.left + viewportRect.width / 2 : clientX;
    const anchorY = clientY === undefined ? viewportRect.top + viewportRect.height / 2 : clientY;
    const offsetX = anchorX - viewportRect.left;
    const offsetY = anchorY - viewportRect.top;
    const canvasX = (flowchartViewport.scrollLeft + offsetX) / zoom - canvasPadding;
    const canvasY = (flowchartViewport.scrollTop + offsetY) / zoom - canvasPadding;

    zoom = Math.max(0.35, Math.min(2.5, nextZoom));
    flowchartCanvas.style.transform = `scale(${zoom})`;
    updateZoomTypography();
    updateCanvasSize();
    flowchartViewport.scrollLeft = (canvasX + canvasPadding) * zoom - offsetX;
    flowchartViewport.scrollTop = (canvasY + canvasPadding) * zoom - offsetY;
    zoomLevel.value = `${Math.round(zoom * 100)}%`;
    zoomLevel.textContent = zoomLevel.value;
    renderConnections();
}

function updateZoomTypography() {
    const counterScale = 1 / zoom;
    for (const node of flowchart.nodes) {
        const element = nodeElements.get(node.id);
        if (!element) continue;

        const shape = element.querySelector('.flowchart-shape');
        const textarea = shape.querySelector('textarea');
        textarea.style.fontSize = `${16 * counterScale}px`;
        fitNodeText(textarea, shape, node.type);
        setNodePosition(element, node);

        const moveButton = element.querySelector('.node-drag-handle');
        moveButton.style.width = `${30 * counterScale}px`;
        moveButton.style.height = `${30 * counterScale}px`;
        const moveIcon = moveButton.querySelector('svg');
        moveIcon.style.width = `${18 * counterScale}px`;
        moveIcon.style.height = `${18 * counterScale}px`;

        const removeButton = element.querySelector('.remove-node-button');
        removeButton.style.width = `${30 * counterScale}px`;
        removeButton.style.height = `${30 * counterScale}px`;
        removeButton.style.fontSize = `${20 * counterScale}px`;

        element.querySelectorAll('.connector-label').forEach(label => {
            label.style.fontSize = `${14 * counterScale}px`;
        });
    }
    emptyFlowchart.style.fontSize = `${14 * counterScale}px`;
}

function updateCanvasSize() {
    let requiredWidth = 1800;
    let requiredHeight = 1200;
    for (const node of flowchart.nodes) {
        const element = nodeElements.get(node.id);
        const shape = element?.querySelector('.flowchart-shape');
        if (!element || !shape) continue;
        requiredWidth = Math.max(requiredWidth, node.x + element.offsetWidth / 2 + 120);
        requiredHeight = Math.max(requiredHeight, node.y + shape.offsetHeight / 2 + 120);
    }

    const nextWidth = Math.ceil(requiredWidth / 600) * 600;
    const nextHeight = Math.ceil(requiredHeight / 600) * 600;
    canvasWidth = Math.max(canvasWidth, nextWidth);
    canvasHeight = Math.max(canvasHeight, nextHeight);
    flowchartCanvas.style.width = `${canvasWidth}px`;
    flowchartCanvas.style.height = `${canvasHeight}px`;
    flowchartCanvas.style.marginLeft = `${canvasPadding * zoom}px`;
    flowchartCanvas.style.marginTop = `${canvasPadding * zoom}px`;
    flowchartScaleWrapper.style.width = `${(canvasWidth + canvasPadding * 2) * zoom}px`;
    flowchartScaleWrapper.style.height = `${(canvasHeight + canvasPadding * 2) * zoom}px`;
}

function addNode(type) {
    const id = flowchart.nextId++;
    const position = defaultPosition(flowchart.nodes.length);
    flowchart.nodes.push(type === 'process'
        ? { id, type, text: '', x: position.x, y: position.y, next: null }
        : { id, type, text: '', x: position.x, y: position.y, yes: null, no: null });
    locked = false;
    closeNodeTypeMenu();
    renderNodes();
    updateActions();
    setStatus('Step added. Drag it into place, enter its text, and connect the handles.');
}

function markEdited() {
    locked = false;
    updateActions();
}

function setNodePosition(element, node) {
    const shape = element.querySelector('.flowchart-shape');
    element.style.left = `${node.x - element.offsetWidth / 2}px`;
    element.style.top = `${node.y - shape.offsetHeight / 2}px`;
}

function fitNodeText(textarea, shape, type) {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.max(textarea.scrollHeight, type === 'decision' ? 72 : 88)}px`;
    if (type === 'decision') {
        shape.style.height = `${Math.max(180, textarea.scrollHeight + 72)}px`;
    }
}

function createHandle(className, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `connector-handle ${className}`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.disabled = locked;
    button.addEventListener('click', event => {
        event.stopPropagation();
        if (!locked) onClick(button);
    });
    return button;
}

function startConnection(node, outlet, button) {
    if (pendingConnection?.sourceId === node.id && pendingConnection.outlet === outlet) {
        cancelPendingConnection();
        return;
    }
    pendingConnection = { sourceId: node.id, outlet };
    nodesList.querySelectorAll('.connector-handle').forEach(handle => {
        handle.classList.toggle('is-selected', handle === button);
        handle.classList.toggle('connection-target', handle.classList.contains('input-handle'));
    });
    cancelConnectionButton.hidden = false;
    setStatus(`Choose a destination step for the ${outlet === 'next' ? 'process' : outlet} output.`);
    renderConnections();
}

function connectToNode(targetNode) {
    if (!pendingConnection) {
        setStatus('Select an output handle first, then choose a destination input.');
        return;
    }
    if (pendingConnection.sourceId === targetNode.id) {
        setStatus('Connect an output to a different step.');
        return;
    }
    const sourceNode = flowchart.nodes.find(node => node.id === pendingConnection.sourceId);
    sourceNode[pendingConnection.outlet] = targetNode.id;
    pendingConnection = null;
    pendingPointer = null;
    cancelConnectionButton.hidden = true;
    markEdited();
    renderNodes();
    setStatus('Connection added. Finish the flow chart when you are ready.');
}

function enableNodeDragging(element, node, dragHandle) {
    dragHandle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || locked) return;
        event.preventDefault();
        const startX = event.clientX;
        const startY = event.clientY;
        const originX = node.x;
        const originY = node.y;
        markEdited();

        const move = moveEvent => {
            if (moveEvent.pointerId !== event.pointerId) return;
            node.x = Math.max(140, originX + (moveEvent.clientX - startX) / zoom);
            node.y = Math.max(100, originY + (moveEvent.clientY - startY) / zoom);
            setNodePosition(element, node);
            updateCanvasSize();
            renderConnections();
        };
        const stop = stopEvent => {
            if (stopEvent.pointerId !== event.pointerId) return;
            document.removeEventListener('pointermove', move);
            document.removeEventListener('pointerup', stop);
            document.removeEventListener('pointercancel', stop);
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', stop);
        document.addEventListener('pointercancel', stop);
    });
}

function renderNodes() {
    nodesList.replaceChildren();
    nodeElements = new Map();
    emptyFlowchart.hidden = flowchart.nodes.length > 0;

    flowchart.nodes.forEach((node, index) => {
        const element = document.createElement('article');
        element.className = 'flowchart-node';
        element.dataset.nodeId = String(node.id);
        element.setAttribute('aria-label', `${node.type === 'process' ? 'Process' : 'Decision'} step ${index + 1}`);

        const tools = document.createElement('div');
        tools.className = 'flowchart-node-tools';
        const dragHandle = document.createElement('button');
        dragHandle.type = 'button';
        dragHandle.className = 'node-drag-handle';
        dragHandle.title = `Move step ${index + 1}`;
        dragHandle.setAttribute('aria-label', `Move step ${index + 1}`);
        dragHandle.disabled = locked;
        const moveIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        moveIcon.setAttribute('viewBox', '0 0 24 24');
        moveIcon.setAttribute('aria-hidden', 'true');
        moveIcon.classList.add('move-icon');
        moveIcon.append(makeSvgElement('path', {
            d: 'M12 3v18 M3 12h18 M12 3l-3 3 M12 3l3 3 M12 21l-3-3 M12 21l3-3 M3 12l3-3 M3 12l3 3 M21 12l-3-3 M21 12l-3 3'
        }));
        dragHandle.append(moveIcon);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'remove-node-button';
        remove.textContent = '×';
        remove.title = `Remove step ${index + 1}`;
        remove.setAttribute('aria-label', `Remove step ${index + 1}`);
        remove.disabled = locked;
        remove.addEventListener('click', () => {
            flowchart.nodes.splice(index, 1);
            flowchart.nodes.forEach(other => {
                for (const outlet of other.type === 'process' ? ['next'] : ['yes', 'no']) {
                    if (other[outlet] === node.id) other[outlet] = null;
                }
            });
            cancelPendingConnection();
            markEdited();
            renderNodes();
            setStatus('Step removed. Any connections to it were cleared.');
        });
        tools.append(dragHandle, remove);

        const shape = document.createElement('div');
        shape.className = `flowchart-shape ${node.type}`;
        const textarea = document.createElement('textarea');
        textarea.value = node.text;
        textarea.rows = 2;
        textarea.placeholder = 'Enter step text...';
        textarea.setAttribute('aria-label', `Text for step ${index + 1}`);
        textarea.disabled = locked;
        textarea.addEventListener('input', () => {
            node.text = textarea.value;
            fitNodeText(textarea, shape, node.type);
            setNodePosition(element, node);
            updateCanvasSize();
            markEdited();
            renderConnections();
        });
        shape.append(textarea);
        element.append(tools, shape);

        element.append(createHandle('input-handle', `Input for step ${index + 1}`, () => connectToNode(node)));
        if (node.type === 'process') {
            element.append(createHandle('process-output', `Connect output from step ${index + 1}`, button =>
                startConnection(node, 'next', button)));
        } else {
            const yesLabel = document.createElement('span');
            yesLabel.className = 'connector-label yes-label';
            yesLabel.textContent = 'Yes';
            const noLabel = document.createElement('span');
            noLabel.className = 'connector-label no-label';
            noLabel.textContent = 'No';
            element.append(
                yesLabel,
                noLabel,
                createHandle('decision-output-yes', `Connect Yes output from step ${index + 1}`, button =>
                    startConnection(node, 'yes', button)),
                createHandle('decision-output-no', `Connect No output from step ${index + 1}`, button =>
                    startConnection(node, 'no', button))
            );
        }

        nodesList.append(element);
        nodeElements.set(node.id, element);
        fitNodeText(textarea, shape, node.type);
        setNodePosition(element, node);
        enableNodeDragging(element, node, dragHandle);
    });

    updateZoomTypography();
    updateCanvasSize();
    addNodeButton.disabled = !loaded || locked;
    nodesList.classList.toggle('is-locked', locked);
    if (locked) cancelPendingConnection();
    renderConnections();
}

function connectorPoint(nodeId, selector) {
    const handle = nodeElements.get(nodeId)?.querySelector(selector);
    if (!handle) return null;
    const handleRect = handle.getBoundingClientRect();
    const canvasRect = flowchartCanvas.getBoundingClientRect();
    return {
        x: (handleRect.left + handleRect.width / 2 - canvasRect.left) / zoom,
        y: (handleRect.top + handleRect.height / 2 - canvasRect.top) / zoom
    };
}

function makeSvgElement(name, attributes = {}) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, value));
    return element;
}

function renderConnections() {
    connectionsSvg.querySelectorAll('.edge-line, .edge-label, .pending-line').forEach(edge => edge.remove());

    for (const node of flowchart.nodes) {
        const outputs = node.type === 'process'
            ? [{ outlet: 'next', targetId: node.next }]
            : [{ outlet: 'yes', targetId: node.yes }, { outlet: 'no', targetId: node.no }];
        for (const { outlet, targetId } of outputs) {
            if (targetId === null || !nodeElements.has(targetId)) continue;
            const outputSelector = node.type === 'process'
                ? '.process-output'
                : `.decision-output-${outlet}`;
            const start = connectorPoint(node.id, outputSelector);
            const end = connectorPoint(targetId, '.input-handle');
            if (!start || !end) continue;

            const bend = Math.max(55, Math.min(150, Math.abs(end.y - start.y) * 0.4));
            let controlOne = { x: start.x, y: start.y + bend };
            if (node.type === 'decision') {
                controlOne = {
                    x: start.x + (outlet === 'yes' ? -70 : 70),
                    y: start.y
                };
            }
            const controlTwo = { x: end.x, y: end.y - bend };
            const path = makeSvgElement('path', {
                class: 'edge-line',
                d: `M ${start.x} ${start.y} C ${controlOne.x} ${controlOne.y}, ${controlTwo.x} ${controlTwo.y}, ${end.x} ${end.y}`,
                'marker-end': 'url(#flowArrow)'
            });
            connectionsSvg.append(path);
        }
    }

    if (pendingConnection) {
        const source = flowchart.nodes.find(node => node.id === pendingConnection.sourceId);
        const selector = source.type === 'process'
            ? '.process-output'
            : `.decision-output-${pendingConnection.outlet}`;
        const start = connectorPoint(source.id, selector);
        if (start && pendingPointer) {
            connectionsSvg.append(makeSvgElement('path', {
                class: 'pending-line',
                d: `M ${start.x} ${start.y} L ${pendingPointer.x} ${pendingPointer.y}`
            }));
        }
    }
}

function cancelPendingConnection() {
    pendingConnection = null;
    pendingPointer = null;
    cancelConnectionButton.hidden = true;
    nodesList.querySelectorAll('.connector-handle').forEach(handle => {
        handle.classList.remove('is-selected', 'connection-target');
    });
    renderConnections();
}

function validateFlowchart() {
    if (!flowchart.nodes.length) return 'Add at least one step before finishing.';
    for (let index = 0; index < flowchart.nodes.length; index += 1) {
        const node = flowchart.nodes[index];
        if (!node.text.trim()) return `Enter text for step ${index + 1}.`;
        if (node.type === 'decision' && (node.yes === null || node.no === null)) {
            return `Connect both Yes and No outputs for decision step ${index + 1}.`;
        }
    }
    return '';
}

function updateActions() {
    finishButton.disabled = !loaded;
    finishButton.textContent = locked ? 'Edit flow chart' : 'Finish / Done';
    compileButton.disabled = !loaded || !locked || saving;
}

function closeNodeTypeMenu() {
    nodeTypeMenu.hidden = true;
    addNodeButton.setAttribute('aria-expanded', 'false');
}

function createGeneratedBlock() {
    const nodeIds = flowchart.nodes.map(node => node.id);
    const lines = [
        `\\def\\FlowNodeIds{${nodeIds.join(',')}}`
    ];
    const edgeItems = [];

    for (const node of flowchart.nodes) {
        const x = (node.x / 50).toFixed(2);
        const y = (-node.y / 50).toFixed(2);
        lines.push(
            `\\expandafter\\def\\csname FlowNodeType${node.id}\\endcsname{${node.type}}`,
            `\\expandafter\\def\\csname FlowNodeX${node.id}\\endcsname{${x}}`,
            `\\expandafter\\def\\csname FlowNodeY${node.id}\\endcsname{${y}}`,
            `\\expandafter\\def\\csname FlowNodeText${node.id}\\endcsname{${latexNodeText(node.text)}}`
        );
        if (node.type === 'process') {
            edgeItems.push(`${node.id}/next/${node.next === null ? 'none' : node.next}`);
        } else {
            edgeItems.push(`${node.id}/Yes/${node.yes === null ? 'none' : node.yes}`);
            edgeItems.push(`${node.id}/No/${node.no === null ? 'none' : node.no}`);
        }
    }
    lines.push(`\\def\\FlowEdgeList{${edgeItems.join(',')}}`);
    return lines.join('\n');
}

function updateTexSource(source) {
    const serialized = `% ${JSON.stringify(flowchart)}`;
    if (!statePattern.test(source) || !generatedPattern.test(source)) {
        throw new Error('Flowchart state markers are missing from the TeX file.');
    }
    return source
        .replace(statePattern, (_, start, _state, end) => `${start}${serialized}${end}`)
        .replace(generatedPattern, (_, start, _generated, end) =>
            `${start}${createGeneratedBlock()}${end}`);
}

async function loadAvailablePdfs() {
    try {
        if (location.protocol === 'file:') throw new Error(localServerHelp);
        const response = await fetch('./pdfs.json');
        if (!response.ok) throw new Error(`Could not load the PDF catalog (${response.status}).`);
        const files = await response.json();
        if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !filenamePattern.test(file))) {
            throw new Error('The PDF catalog has an invalid format.');
        }
        pdfList.replaceChildren();
        if (!files.length) {
            pdfList.textContent = 'No PDFs are currently available.';
            return;
        }
        for (const filename of files) {
            const label = document.createElement('label');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = filename;
            checkbox.addEventListener('change', updatePdfSelection);
            label.append(checkbox, document.createTextNode(` ${filename}.pdf`));
            pdfList.append(label);
        }
        selectAllPdfs.disabled = false;
        updatePdfSelection();
    } catch (error) {
        pdfList.textContent = 'Available PDFs could not be loaded.';
        downloadStatus.textContent = error.message;
    }
}

function updatePdfSelection() {
    const checkboxes = [...pdfList.querySelectorAll('input[type="checkbox"]')];
    const selectedCount = checkboxes.filter(checkbox => checkbox.checked).length;
    selectAllPdfs.checked = checkboxes.length > 0 && selectedCount === checkboxes.length;
    selectAllPdfs.indeterminate = selectedCount > 0 && selectedCount < checkboxes.length;
    downloadSelected.disabled = selectedCount === 0;
}

addNodeButton.addEventListener('click', () => {
    const open = nodeTypeMenu.hidden;
    nodeTypeMenu.hidden = !open;
    addNodeButton.setAttribute('aria-expanded', String(open));
});

cancelConnectionButton.addEventListener('click', cancelPendingConnection);

flowchartViewport.addEventListener('pointermove', event => {
    if (!pendingConnection) return;
    const canvasRect = flowchartCanvas.getBoundingClientRect();
    pendingPointer = {
        x: (event.clientX - canvasRect.left) / zoom,
        y: (event.clientY - canvasRect.top) / zoom
    };
    renderConnections();
});

flowchartViewport.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('.flowchart-node')) return;
    if (![flowchartCanvas, nodesList, connectionsSvg].includes(event.target)) return;

    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const scrollLeft = flowchartViewport.scrollLeft;
    const scrollTop = flowchartViewport.scrollTop;
    flowchartViewport.classList.add('is-panning');

    const move = moveEvent => {
        if (moveEvent.pointerId !== event.pointerId) return;
        flowchartViewport.scrollLeft = scrollLeft - (moveEvent.clientX - startX);
        flowchartViewport.scrollTop = scrollTop - (moveEvent.clientY - startY);
    };
    const stop = stopEvent => {
        if (stopEvent.pointerId !== event.pointerId) return;
        flowchartViewport.classList.remove('is-panning');
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', stop);
        document.removeEventListener('pointercancel', stop);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', stop);
    document.addEventListener('pointercancel', stop);
});

flowchartViewport.addEventListener('wheel', event => {
    if (!event.deltaY) return;
    event.preventDefault();
    setZoom(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1), event.clientX, event.clientY);
}, { passive: false });

flowchartViewport.addEventListener('scroll', renderConnections);
window.addEventListener('resize', renderConnections);
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && pendingConnection) cancelPendingConnection();
});

nodeTypeMenu.querySelectorAll('[data-node-type]').forEach(button => {
    button.addEventListener('click', () => addNode(button.dataset.nodeType));
});

finishButton.addEventListener('click', () => {
    if (locked) {
        locked = false;
        renderNodes();
        updateActions();
        setStatus('Editing is enabled. Finish the flow chart again before compiling.');
        return;
    }
    const validationMessage = validateFlowchart();
    if (validationMessage) {
        setStatus(validationMessage);
        return;
    }
    locked = true;
    renderNodes();
    updateActions();
    setStatus('Flow chart locked. Compile the PDF when you are ready.');
});

selectAllPdfs.addEventListener('change', () => {
    pdfList.querySelectorAll('input[type="checkbox"]').forEach(checkbox => {
        checkbox.checked = selectAllPdfs.checked;
    });
    updatePdfSelection();
});

downloadSelected.addEventListener('click', () => {
    const selected = [...pdfList.querySelectorAll('input[type="checkbox"]:checked')];
    if (!selected.length) {
        downloadStatus.textContent = 'Select at least one PDF to download.';
        return;
    }
    for (const checkbox of selected) {
        const link = document.createElement('a');
        link.href = `./pdfs/${encodeURIComponent(checkbox.value)}.pdf`;
        link.download = `${checkbox.value}.pdf`;
        document.body.append(link);
        link.click();
        link.remove();
    }
    downloadStatus.textContent = `Started ${selected.length} download${selected.length === 1 ? '' : 's'}.`;
});

tokenField.addEventListener('change', () => {
    if (!loaded && tokenField.value.trim()) loadFlowchart();
});

form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!locked) {
        setStatus('Finish the flow chart before compiling it.');
        return;
    }
    const token = tokenField.value.trim();
    const filename = filenameField.value.trim().replace(/\.pdf$/i, '');
    if (!token) {
        setStatus('Enter a GitHub token with Contents and Actions write access.');
        tokenField.focus();
        return;
    }
    if (!filenamePattern.test(filename)) {
        setStatus('Enter a PDF name using only letters, numbers, hyphens or underscores (up to 80 characters).');
        return;
    }

    saving = true;
    updateActions();
    try {
        setStatus('Saving the flow chart to GitHub...');
        const file = await githubRequest(
            `https://api.github.com/repos/${repo}/contents/${sourcePath}?ref=main`,
            token
        );
        const updated = updateTexSource(decodeContent(file.content));
        await githubRequest(`https://api.github.com/repos/${repo}/contents/${sourcePath}`, token, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: 'Update flowchart source',
                content: encodeContent(updated),
                sha: file.sha,
                branch: 'main'
            })
        });

        setStatus('Starting PDF build...');
        await githubRequest(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, token, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ref: 'main',
                inputs: { pdf_name: filename, document_type: 'flowchart' }
            })
        });
        setStatus('Build started. The PDF will appear after the workflow finishes.');
    } catch (error) {
        setStatus(`Could not complete the build: ${error.message}`);
    } finally {
        saving = false;
        updateActions();
    }
});

updateCanvasSize();
flowchartViewport.scrollLeft = canvasPadding * zoom;
flowchartViewport.scrollTop = canvasPadding * zoom;
loadFlowchart();
loadAvailablePdfs();
