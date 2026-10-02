package main

import (
	"errors"
	"fmt"

	"github.com/zalando/go-keyring"
)

const keychainService = "k8flare"

type keychainStore struct{}

func (keychainStore) load(key string) (string, error) {
	value, err := keyring.Get(keychainService, key)
	if errors.Is(err, keyring.ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", keychainError(err)
	}
	return value, nil
}

func (keychainStore) save(key, value string) error {
	err := keyring.Set(keychainService, key, value)
	if err == nil || errors.Is(err, keyring.ErrSetDataTooBig) {
		return err
	}
	return keychainError(err)
}

func (keychainStore) remove(key string) error {
	err := keyring.Delete(keychainService, key)
	if err == nil || errors.Is(err, keyring.ErrNotFound) {
		return nil
	}
	return keychainError(err)
}

func keychainError(err error) error {
	return fmt.Errorf("the operating system's credential store is not usable, and k8flare keeps tokens nowhere else: %w", err)
}
