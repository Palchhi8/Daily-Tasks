const { createApp } = require('./app');

const PORT = process.env.PORT || 4050;
const app = createApp();

app.listen(PORT, () => {
  console.log(`Community Q&A Platform API listening on http://localhost:${PORT}`);
});
