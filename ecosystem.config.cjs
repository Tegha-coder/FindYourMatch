// PM2 process file for a single-instance Node deployment (Hostinger VPS).
// Keep instances at 1: the app keeps sessions, sockets and JSON data in memory.
module.exports = {
    apps: [
        {
            name: 'findyourmatch',
            script: 'app.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_memory_restart: '600M',
            env: {
                NODE_ENV: 'production',
                PORT: 8080
            }
        }
    ]
};
