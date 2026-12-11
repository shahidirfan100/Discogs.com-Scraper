FROM apify/actor-node-playwright-chrome:22-1.65.1

COPY --chown=myuser:myuser package*.json ./

RUN npm --quiet set progress=false \
	&& npm ci --omit=dev --omit=optional \
	&& node -e "const v=require('./node_modules/playwright/package.json').version; if(v!=='1.65.1') throw new Error('playwright '+v+' does not match the 1.65.1 image'); console.log('playwright', v)" \
	&& node -e "import('patchright').then(() => console.log('patchright OK'))" \
	&& rm -rf ~/.npm

COPY --chown=myuser:myuser . ./

CMD npm start --silent
