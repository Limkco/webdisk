import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { readPublic } from './helpers.mjs';

function bootAdminWithStyles() {
    const managerCss = readPublic('manager.css');
    const html = readPublic('admin.html').replace(
        '<link rel="stylesheet" href="/manager.css">',
        `<style>${managerCss}</style>`
    );
    return new JSDOM(html, { pretendToBeVisual: true });
}

test('admin layout aligns form rows, uses expandable storage cards, and contains wide tables', () => {
    const { window } = bootAdminWithStyles();
    const { document } = window;

    const formRowStyle = window.getComputedStyle(document.querySelector('.form-row'));
    assert.equal(formRowStyle.flexWrap, 'wrap', 'form controls should wrap rather than overflow');
    assert.equal(formRowStyle.alignItems, 'flex-end', 'fields and action buttons should share a baseline');

    for (const tableId of ['fileSaveOperationsTable', 'recordingFeaturesTable', 'auditTable']) {
        const table = document.getElementById(tableId);
        assert.ok(table?.parentElement.classList.contains('admin-table-scroll'), `${tableId} should scroll inside its own wrapper`);
    }
    const storageGrid = document.getElementById('storageSourceList');
    assert.ok(storageGrid.classList.contains('storage-source-grid'), 'storage sources should render in a responsive card grid by default');
    assert.equal(window.getComputedStyle(storageGrid).display, 'grid', 'storage source cards should use CSS Grid');
    assert.equal(window.getComputedStyle(storageGrid).gridAutoRows, 'auto', 'each implicit row should size itself from its content');
    assert.equal(window.getComputedStyle(storageGrid).alignItems, 'start', 'cards should keep their own content height instead of stretching to a taller sibling');
    assert.ok(document.querySelector('[data-storage-view="grid"][aria-pressed="true"]'), 'grid view should be selected initially');
    assert.ok(document.querySelector('[data-storage-view="table"][aria-pressed="false"]'), 'table view should be available as an alternative');
    const sampleCard = document.createElement('details');
    sampleCard.className = 'storage-source-card';
    sampleCard.innerHTML = '<summary class="storage-card-summary">Storage source</summary><div class="storage-card-details"><button class="btn">Edit</button></div>';
    storageGrid.appendChild(sampleCard);
    const sampleCardStyle = window.getComputedStyle(sampleCard);
    const storageCardRule = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules])
        .find(rule => rule.selectorText === '#multiStorageSection .storage-source-card');
    assert.ok(storageCardRule, 'storage cards should have a dedicated layout rule');
    assert.equal(storageCardRule.style.getPropertyValue('height'), '', 'cards should not have a fixed or percentage height that stretches them');
    assert.equal(sampleCardStyle.borderTopWidth, '1px', 'every card should have a visible border');
    assert.equal(sampleCardStyle.borderTopColor, 'rgb(184, 194, 206)', 'card borders should contrast against the panel');
    assert.equal(sampleCardStyle.backgroundColor, 'rgb(248, 250, 252)', 'card surfaces should be visually distinct from the panel');
    assert.equal(window.getComputedStyle(sampleCard.querySelector('summary')).cursor, 'pointer', 'card summary should invite click-to-expand');
    assert.ok(sampleCard.querySelector('.storage-card-details [type="button"], .storage-card-details .btn'), 'actions belong to the expanded card body');
    assert.ok(document.getElementById('metricsUsers').classList.contains('admin-table-scroll'), 'the generated usage table should have an overflow-safe host');

    const actions = document.createElement('div');
    actions.className = 'storage-actions';
    const button = document.createElement('button');
    button.className = 'btn btn-sm';
    button.textContent = '验证保存协议';
    actions.appendChild(button);
    document.body.appendChild(actions);
    assert.equal(window.getComputedStyle(actions).display, 'grid', 'storage actions should use a consistent button grid');
    assert.equal(window.getComputedStyle(button).width, '100%', 'storage action buttons should share a column width');
    assert.equal(window.getComputedStyle(button).whiteSpace, 'normal', 'long action labels should wrap inside their cells');

    const offlineGrid = document.querySelector('#systemBackupSection .backup-grid--offline');
    assert.equal(window.getComputedStyle(offlineGrid).alignItems, 'stretch', 'offline backup cards should align to the same height');
    assert.equal(window.getComputedStyle(offlineGrid.querySelector('.backup-offline-item')).alignItems, 'stretch', 'backup file controls and actions should fill the card width');

    window.close();
});

test('admin layout includes compact viewport rules for cards, permissions, and navigation', () => {
    const html = readPublic('admin.html');
    assert.match(html, /@media\s*\(max-width:\s*560px\)/, 'admin page should define a narrow-screen breakpoint');
    assert.match(html, /@media\s*\(max-width:\s*560px\)[\s\S]*?#multiStorageSection\s+\.storage-source-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/, 'storage cards should stack at phone widths');
    assert.match(html, /@media\s*\(max-width:\s*560px\)[\s\S]*?\.admin-container\s*\{[^}]*padding:\s*16px/, 'the outer panel should shed padding on phones');
    assert.match(html, /\.user-permission-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/, 'permission options should become a single column on phones');
    assert.match(html, /\.user-info,\s*\.user-actions\s*\{\s*width:\s*100%\s*;\s*\}/, 'runtime user controls should occupy the available mobile row width');
});
