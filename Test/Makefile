
# Compiler and flags
CC = gcc
CFLAGS = -Wall -Wextra -std=c11 -g

# Libraries to link
LDLIBS = -lm -lpthread -lcurl -lssl -lcrypto -lz -lxml2 -ljpeg -lpng -lsqlite3 -lSDL2 -lSDL2_image -lSDL2_mixer \
         -lSDL2_ttf -lGLEW -lGL -lglfw -lopenal -lfreetype -lassimp -lboost_system -lboost_filesystem \
         -lreadline -lncurses -lhdf5 -lsndfile

# Source and target
SRC = main.c utils.c networking.c
OBJ = $(SRC:.c=.o)
TARGET = my_app

# Build target
$(TARGET): $(OBJ)
	$(CC) $(CFLAGS) -o $@ $^ $(LDLIBS)

# Compile .c to .o
%.o: %.c
	$(CC) $(CFLAGS) -c $< -o $@

# Clean build artifacts
clean:
	rm -f $(OBJ) $(TARGET)
