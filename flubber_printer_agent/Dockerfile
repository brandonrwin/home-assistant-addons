# The add-on's image, built by the Supervisor on the HA host. ffmpeg only remuxes the camera's
# H.264 (no re-encode), so this runs fine on a Pi.
FROM node:24-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json agent.js ./
COPY lib ./lib
CMD ["node", "agent.js"]
