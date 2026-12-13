# snapgit serve in a container: the review page, sign-in and the settler for one repository on any git host.
#
#   docker build -t snapgit .
#   docker run -d --name snapgit -p 8787:8787 -v snapgit-data:/data \
#     -v ~/.ssh/snapgit_deploy_key:/root/.ssh/id_ed25519:ro -v ~/.ssh/known_hosts:/root/.ssh/known_hosts:ro \
#     -e SNAPGIT_REPO=git@gitlab.example.com:team/app.git -e SNAPGIT_PUBLIC_URL=https://snapgit.example.com snapgit
#   docker exec snapgit snapgit serve user add "Ana <ana@example.com>"
FROM node:22-alpine
RUN apk add --no-cache git openssh-client ca-certificates
WORKDIR /app
COPY package.json README.md LICENSE ./
COPY bin bin
COPY src src
COPY web web
COPY skills skills
RUN rm -rf web/api web/vercel.json web/assets/snapgit-tiktok.mp4 \
 && ln -s /app/bin/snapgit.js /usr/local/bin/snapgit \
 && git config --system --add safe.directory '*'
ENV SNAPGIT_DATA=/data SNAPGIT_HOST=0.0.0.0 PORT=8787
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["snapgit", "serve"]
