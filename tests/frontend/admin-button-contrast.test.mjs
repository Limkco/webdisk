import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { readPublic } from './helpers.mjs';

function parseRgb(value) {
    const match = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(value);
    return match ? match.slice(1).map(Number) : null;
}

function luminance(rgb) {
    const linear = rgb.map(channel => {
        const normalized = channel / 255;
        return normalized <= 0.04045
            ? normalized / 12.92
            : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrastRatio(foreground, background) {
    const lighter = Math.max(luminance(foreground), luminance(background));
    const darker = Math.min(luminance(foreground), luminance(background));
    return (lighter + 0.05) / (darker + 0.05);
}

test('admin page buttons retain readable foreground/background contrast', () => {
    const managerCss = readPublic('manager.css');
    const adminHtml = readPublic('admin.html').replace(
        '<link rel="stylesheet" href="/manager.css">',
        `<style>${managerCss}</style>`
    );
    const { window } = new JSDOM(adminHtml, { pretendToBeVisual: true });
    const { document } = window;

    // Cover runtime-created user-management and visibility buttons.
    const dynamicButtons = document.createElement('div');
    for (const className of ['btn', 'btn primary-btn', 'btn success-btn', 'btn danger-btn', 'btn warning-btn']) {
        const button = document.createElement('button');
        button.className = className;
        button.textContent = className;
        dynamicButtons.appendChild(button);
    }
    document.body.appendChild(dynamicButtons);

    // Storage actions use scoped light buttons plus enable/disable state colors.
    const storageActions = document.createElement('div');
    storageActions.className = 'storage-actions';
    for (const className of ['btn btn-sm', 'btn btn-sm danger-btn']) {
        const button = document.createElement('button');
        button.className = className;
        button.textContent = className;
        storageActions.appendChild(button);
    }
    for (const enabled of ['0', '1']) {
        const button = document.createElement('button');
        button.className = 'btn btn-sm';
        button.dataset.storageToggle = 'source';
        button.dataset.enabled = enabled;
        button.textContent = `storage source state ${enabled}`;
        storageActions.appendChild(button);
    }
    document.body.appendChild(storageActions);

    const folderButton = document.createElement('button');
    folderButton.className = 'btn';
    folderButton.textContent = '挂载子目录';
    folderButton.style.cssText = 'color:#2563eb;background:#f1f5f9;';
    document.body.appendChild(folderButton);

    const buttons = [...document.querySelectorAll('button')];
    assert.ok(buttons.length >= 20, 'the audit should cover the full admin page and generated button variants');
    for (const button of buttons) {
        const style = window.getComputedStyle(button);
        const foreground = parseRgb(style.color);
        const background = parseRgb(style.backgroundColor);
        const label = button.textContent.trim().replace(/\s+/g, ' ') || button.className || '<unlabelled button>';
        assert.ok(foreground, `${label}: foreground color should resolve to RGB`);
        assert.ok(background, `${label}: background color should resolve to RGB`);
        const ratio = contrastRatio(foreground, background);
        assert.ok(ratio >= 4.5, `${label}: contrast ratio ${ratio.toFixed(2)}:1 is below 4.5:1`);
    }

    window.close();
});
