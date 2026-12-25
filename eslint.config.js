'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const rules = {
    'eqeqeq': ['error', 'always', { null: 'ignore' }],
    'no-var': 'error',
    'prefer-const': 'error',
    'no-control-regex': 'off',     // matched on purpose: to clean text, and as marks in the Markdown renderer
    'no-empty': ['error', { allowEmptyCatch: true }],
    'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none', ignoreRestSiblings: true }],
    'no-return-assign': 'error',
    'no-self-compare': 'error',
    'no-throw-literal': 'error',
    'no-eval': 'error',
    'no-implied-eval': 'error',
    'no-new-func': 'error',
};

// The browser scripts are plain files that share one global scope, loaded in this order by index.html.
const shared = {
    'public/scripts/core.js': ['log', '$', 'appName', 'isPhoneLayout', 'escapeHtml', 'copyText', 'readLobby', 'formatTime', 'EndOfLog',
        'SoundManager', 'NotificationManager', 'WindowManager', 'BaseApp'],
    'public/scripts/clients.js': ['fetchJson', 'SocketLink', 'ChatClient', 'CallClient', 'JSAIClient', 'ConversationStore'],
    'public/scripts/apps/chat.js': ['JSChatApp'],
    'public/scripts/apps/ai.js': ['Markdown', 'JSAIApp'],
    'public/scripts/apps/tube.js': ['JSTubeApp'],
    'public/scripts/apps/call.js': ['JSCallApp'],
    'public/scripts/desktop.js': ['desktop', 'JSOS_VERSION'],
};
const sharedBy = (file) => Object.fromEntries(Object.entries(shared).filter(([owner]) => owner !== file).flatMap(([, names]) => names.map((name) => [name, 'readonly'])));

module.exports = [
    { ignores: ['.cache/', 'public/scripts/vendor/'] },
    js.configs.recommended,
    {
        files: ['**/*.js'],
        ignores: ['public/**'],
        languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: globals.node },
        rules,
    },
    {
        // Parts of these tests run in the page.
        files: ['test/e2e/*.js'],
        languageOptions: { globals: { ...globals.browser, ...sharedBy(''), Hls: 'readonly' } },
    },
    ...Object.keys(shared).map((file) => ({
        files: [file],
        // ES2020 is what the oldest supported browsers can parse; anything newer would leave them with a blank page.
        languageOptions: { ecmaVersion: 2020, sourceType: 'script', globals: { ...globals.browser, ...sharedBy(file), Hls: 'readonly' } },
        rules: { ...rules, 'no-unused-vars': ['error', { ...rules['no-unused-vars'][1], varsIgnorePattern: `^(${shared[file].map((name) => name.replace('$', '\\$')).join('|')})$` }] },
    })),
    {
        files: ['public/scripts/start.js', 'public/scripts/config.js'],
        languageOptions: { ecmaVersion: 2020, sourceType: 'script', globals: globals.browser },
        rules,
    },
    {
        files: ['public/sw.js'],
        languageOptions: { ecmaVersion: 2020, sourceType: 'script', globals: globals.serviceworker },
        rules,
    },
];
